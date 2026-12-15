#!/usr/bin/python3
# cc-context backfill for transcripts past $.fs.read's 4 MiB: the same rules as hooks/backfill.ts
# (and the parts of hooks/model.ts it uses), streaming the file line by line.
#
#   /usr/bin/python3 -I backfill.py <transcript.jsonl> [--max-steps 1500] [--summary]
#
# Prints one JSON object: the Ledger (field names as in hooks/schema.ts), or with --summary a
# SessionSummary for the insights importer. Python 3.9, standard library only.

import datetime
import json
import math
import re
import sys

LIMITS = {'steps': 1500, 'events': 400, 'spans': 3000, 'fileOps': 600, 'commands': 400, 'previewChars': 120}
OUTPUT_MAX = 3_500_000
PROMPT_CHARS = 200
PROMPTS_MAX = 300
INPUTS_MAX = 8
STEP_TOOLS_MAX = 6
DETAIL_CHARS = 200
OUTPUT_PREVIEW_CHARS = 1500
COMMAND_CHARS = 2000
DESCRIPTION_CHARS = 300
IDLE_MIN_MS = 120_000
SPAN_JOIN_MS = 50
SYSTEM_SHARE = 0.47
CATS = ('system', 'tools', 'user', 'inject', 'skill', 'assistant', 'tool')

# ---------------------------------------------------------------------------------------------
# Estimator (SPEC §2; model.ts estimateTokens)

CJK = re.compile('[　-ヿ㐀-䶿一-鿿가-힯＀-￯]')
CHARS_PER_TOKEN = {'system': 2.43, 'message': 2.31, 'tools': 4.28}
IMAGE_MAX_TOKENS = 1600


def js_len(text):
    # String length as JavaScript counts it (UTF-16 code units)
    return len(text) if text.isascii() else len(text.encode('utf-16-le', 'surrogatepass')) // 2


def js_slice(text, n):
    # The first n UTF-16 units, never ending inside a surrogate pair (backfill.ts: cut)
    if text.isascii():
        return text[:n]
    units = 0
    for i, c in enumerate(text):
        units += 2 if ord(c) > 0xFFFF else 1
        if units > n:
            return text[:i]
    return text


def estimate_tokens(text, kind='message'):
    if not text:
        return 0
    n = js_len(text)
    if kind == 'tools':
        return math.ceil(n / CHARS_PER_TOKEN['tools'])
    cjk = 0 if text.isascii() else len(CJK.findall(text))
    return math.ceil((n - cjk) / CHARS_PER_TOKEN[kind] + cjk * 1.16) + 4


def js_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def rec(v):
    return v if isinstance(v, dict) else None


def s_(v):
    return v if isinstance(v, str) else ''


def n_(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else 0


def a_(v):
    return v if isinstance(v, list) else []


def tool_result_text(block):
    content = block.get('content')
    if isinstance(content, str):
        return content
    return '\n'.join(s_(p.get('text')) for p in a_(content) if isinstance(p, dict) and p.get('type') == 'text')


def block_tokens(block):
    t = block.get('type')
    if t == 'text':
        return estimate_tokens(s_(block.get('text')))
    if t == 'tool_use':
        return estimate_tokens(s_(block.get('name')) + js_json(block.get('input') or {}))
    if t == 'tool_result':
        images = sum(1 for p in a_(block.get('content')) if isinstance(p, dict) and p.get('type') == 'image')
        return estimate_tokens(tool_result_text(block)) + images * IMAGE_MAX_TOKENS
    if t in ('image', 'document'):
        return IMAGE_MAX_TOKENS
    if t in ('thinking', 'redacted_thinking'):
        return 0
    return estimate_tokens(js_json(block))


# ---------------------------------------------------------------------------------------------
# Classifier (SPEC §5; model.ts classifyBlock)

SKILL_BODY = 'Base directory for this skill:'
MACHINE_TAGS = {'system-reminder', 'task-notification', 'command-name', 'command-message', 'command-args',
                'user-prompt-submit-hook', 'bash-input', 'bash-stdout', 'bash-stderr'}
SKILL_ATTACHMENTS = {'skill_listing', 'invoked_skills'}
TAG_RE = re.compile(r'^<([a-z][a-z0-9-]*)>')
COMMAND_RE = re.compile(r'<command-name>\s*/?([^<\s]+)\s*</command-name>')


def is_skill_body(text):
    return text.lstrip().startswith(SKILL_BODY)


def machine_tag(text):
    m = TAG_RE.match(text.lstrip())
    if not m:
        return None
    tag = m.group(1)
    return tag if tag in MACHINE_TAGS or tag.startswith('local-command-') else None


def is_skill_command(text, skill_names):
    m = COMMAND_RE.search(text)
    if not m:
        return False
    if skill_names:
        return m.group(1) in skill_names
    return not re.search(r'<command-name>\s*/', text)


def classify_text(text, is_meta, is_compact_summary, from_skill, skill_names):
    if not text.strip():
        return None
    if is_compact_summary:
        return 'inject'
    if from_skill or is_skill_body(text) or is_skill_command(text, skill_names):
        return 'skill'
    if is_meta or machine_tag(text) is not None:
        return 'inject'
    return 'user'


def classify_user_block(block, is_meta, is_compact_summary, from_skill, skill_names, tool_name):
    t = block.get('type')
    if t in ('thinking', 'redacted_thinking'):
        return None
    if t == 'tool_result':
        return 'skill' if tool_name == 'Skill' or SKILL_BODY in tool_result_text(block) else 'tool'
    if t == 'text':
        return classify_text(s_(block.get('text')), is_meta, is_compact_summary, from_skill, skill_names)
    return 'inject' if is_meta else 'user'


# ---------------------------------------------------------------------------------------------
# Anchoring (model.ts largestRemainder / anchorParts)

def largest_remainder(weights, total):
    clean = [w if isinstance(w, (int, float)) and math.isfinite(w) and w > 0 else 0 for w in weights]
    s = sum(clean)
    units = max(0, int(math.floor(total + 0.5)))
    if s <= 0 or units == 0:
        return [0 for _ in clean]
    exact = [w / s * units for w in clean]
    out = [int(math.floor(v)) for v in exact]
    left = units - sum(out)
    order = sorted(range(len(exact)), key=lambda i: (-(exact[i] - math.floor(exact[i])), -clean[i], i))
    k = 0
    while left > 0 and order:
        out[order[k]] += 1
        left -= 1
        k = (k + 1) % len(order)
    return out


def js_round(x):
    return int(math.floor(x + 0.5))


def anchor_parts(estimated, target, fixed):
    fixed_cats = [c for c in CATS if c in fixed]
    fixed_values = [max(0, js_round(n_(fixed[c]))) for c in fixed_cats]
    base = {c: 0 for c in CATS}
    for c, v in zip(fixed_cats, fixed_values):
        base[c] = v
    free = [c for c in CATS if c not in fixed]
    if not target > 0:
        for c in free:
            base[c] = max(0, js_round(n_(estimated[c])))
        return base
    units = js_round(target)
    fixed_sum = sum(fixed_values)
    if fixed_sum >= units or not free:
        weights = fixed_values if fixed_sum > 0 else [1 for _ in fixed_cats]
        out = {c: 0 for c in CATS}
        for c, v in zip(fixed_cats, largest_remainder(weights, units)):
            out[c] = v
        return out
    rest = units - fixed_sum
    weights = [n_(estimated[c]) for c in free]
    if all(not w > 0 for w in weights):
        base['user' if 'user' in free else free[0]] = rest
        return base
    for c, v in zip(free, largest_remainder(weights, rest)):
        base[c] = v
    return base


# ---------------------------------------------------------------------------------------------
# Formatting (model.ts fmtWan)

def fmt_wan(n):
    sign = '-' if n < 0 else ''
    a = abs(n)
    if js_round(a) < 10_000:
        return sign + str(js_round(a))
    if a < 99_995_000:
        return '%s%.1f 万' % (sign, a / 1e4)
    return '%s%.2f 亿' % (sign, a / 1e8)


# ---------------------------------------------------------------------------------------------
# Commands: the head program of a shell line (model.ts headProgram)

WRAPPERS = {'sudo', 'doas', 'time', 'nice', 'env', 'command', 'builtin', 'nohup', 'exec', 'timeout', 'stdbuf',
            'caffeinate', 'noglob', 'nocorrect'}
WRAPPER_VALUE_FLAGS = {
    'sudo': {'-u', '-g', '-p', '-C', '-D', '-h', '-r', '-t', '-U', '-R', '--user', '--group', '--prompt', '--chdir', '--host'},
    'doas': {'-u', '-C'},
    'env': {'-u', '-C', '-S', '--unset', '--chdir', '--split-string'},
    'nice': {'-n', '--adjustment'},
    'time': {'-f', '-o', '--format', '--output'},
    'timeout': {'-s', '-k', '--signal', '--kill-after'},
    'stdbuf': {'-i', '-o', '-e'},
    'caffeinate': {'-t', '-w'},
    'exec': {'-a'},
}
SETUP = {'cd', 'pushd', 'popd', 'export', 'set', 'unset', 'source', '.', 'ulimit', 'umask', 'trap', 'shopt',
         'alias', 'local', 'declare', 'typeset', 'readonly'}
KEYWORDS = {'[', '[[', 'for', 'if', 'while', 'until', 'case', 'do', 'then', 'else', 'elif', 'function', 'select',
            'coproc', 'done', 'fi', 'esac'}
SHELLS = {'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish'}
ASSIGNMENT = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*\+?=')
REDIRECTION = re.compile(r'^(?:&>>?|\d*(?:>>?|<<<|<<-?|<>|<|>\|)&?)')


def read_word(text):
    i, word, any_ = 0, '', False
    while i < len(text):
        c = text[i]
        if c in ('"', "'"):
            close = text.find(c, i + 1)
            end = len(text) if close == -1 else close
            word += text[i + 1:end]
            i = end + 1
            any_ = True
            continue
        if c == '\\' and i + 1 < len(text):
            word += text[i + 1]
            i += 2
            any_ = True
            continue
        if c.isspace() or c in ';&|()<>':
            break
        word += c
        i += 1
        any_ = True
    return (word, min(i, len(text))) if any_ else None


def statement_end(text):
    quote = None
    i = 0
    while i < len(text):
        c = text[i]
        if quote is not None:
            if c == quote:
                quote = None
            elif c == '\\' and quote == '"':
                i += 1
            i += 1
            continue
        if c in ('"', "'"):
            quote = c
        elif c == '\\':
            i += 1
        elif c in (';', '\n'):
            return i + 1
        elif c in ('&', '|'):
            pair = text[i + 1:i + 2] == c
            if not (c == '|' and not pair) and not (c == '&' and i > 0 and text[i - 1] == '>'):
                return i + (2 if pair else 1)
        i += 1
    return -1


def basename(word):
    cut = word.rfind('/')
    return word[cut + 1:] if 0 <= cut < len(word) - 1 else word


def takes_value(wrapper, flag):
    flags = WRAPPER_VALUE_FLAGS.get(wrapper)
    if flags is None or '=' in flag:
        return False
    if flag in flags:
        return True
    return bool(re.match(r'^-[A-Za-z]{2,}$', flag)) and ('-' + flag[-1]) in flags


def skip_wrapper(name, text):
    i, has_duration = 0, False
    for _ in range(32):
        ws = re.match(r'^[ \t]+', text[i:])
        if ws is None:
            break
        i += len(ws.group(0))
        tail = text[i:]
        if tail == '' or re.match(r'^[;|&#\n]', tail):
            return None
        if re.match(r'^--(?:\s|$)', tail):
            i += 2
            continue
        if name in ('env', 'sudo', 'doas') and ASSIGNMENT.match(tail):
            w = read_word(tail)
            i += w[1] if w else len(tail)
            continue
        flag = re.match(r'^-{1,2}[A-Za-z0-9][A-Za-z0-9_-]*(?:=\S*)?', tail)
        if flag:
            i += len(flag.group(0))
            if takes_value(name, flag.group(0)):
                gap = len(re.match(r'^[ \t]*', text[i:]).group(0))
                w = read_word(text[i + gap:])
                i += gap + (w[1] if w else 0)
            continue
        if name == 'timeout' and not has_duration:
            w = read_word(tail)
            i += w[1] if w else 0
            has_duration = True
            continue
        break
    rest = text[i:].lstrip()
    return None if rest == '' or re.match(r'^[;|&#]', rest) else rest


def shell_inline(text):
    rest = text
    for _ in range(8):
        rest = rest.lstrip(' \t')
        flag = re.match(r'^-[A-Za-z]+', rest)
        if flag is None:
            return None
        rest = rest[len(flag.group(0)):]
        if 'c' in flag.group(0):
            w = read_word(rest.lstrip(' \t'))
            return w[0] if w else None
    return None


def resolve_var(word, variables):
    m = re.match(r'^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$', word)
    return word if m is None else variables.get(m.group(1), word)


def head_program(command, depth=0):
    if command.strip() == '':
        return ''
    variables = {}
    rest = command
    for _ in range(64):
        rest = re.sub(r'^(?:[\s;&]|\\\r?\n)+', '', rest)
        if rest == '':
            return 'shell'
        if rest.startswith('#'):
            nl = rest.find('\n')
            if nl == -1:
                return 'shell'
            rest = rest[nl + 1:]
            continue
        if re.match(r'^(?:\(|\{\s|!\s)', rest):
            rest = rest[1:]
            continue
        redirect = REDIRECTION.match(rest)
        if redirect:
            after = rest[len(redirect.group(0)):].lstrip(' \t')
            w = read_word(after)
            rest = after[w[1] if w else 0:]
            continue
        if ASSIGNMENT.match(rest):
            w = read_word(rest)
            eq = w[0].find('=') if w else -1
            if w and eq > 0:
                variables[re.sub(r'\+$', '', w[0][:eq])] = w[0][eq + 1:]
            rest = rest[w[1] if w else len(rest):]
            continue
        head = read_word(rest)
        if head is None:
            return 'shell'
        name = basename(resolve_var(head[0], variables))
        after = rest[head[1]:]
        if name in SETUP:
            end = statement_end(after)
            if end == -1 or after[end:].strip() == '':
                return name
            rest = after[end:]
            continue
        if name in WRAPPERS:
            if name == 'command' and re.match(r'^\s+-[A-Za-z]*[vV]', after):
                return name
            inner = skip_wrapper(name, after)
            if inner is None:
                return name
            rest = inner
            continue
        if name in SHELLS and depth < 4:
            inline = shell_inline(after)
            if inline is not None:
                return head_program(inline, depth + 1) or name
        if name in KEYWORDS or name.startswith('$') or after.startswith('('):
            return 'shell'
        return name
    return 'shell'


# ---------------------------------------------------------------------------------------------
# Tool calls → file ops and commands (model.ts fileOpsFromTool / commandFromTool)

IMAGE_EXT = re.compile(r'\.(?:png|jpe?g|gif|webp)$', re.I)
DENIED = re.compile(r"doesn't want to proceed|was rejected|permission to use [^\n]* (?:has been|was) denied|denied by", re.I)


def lines_of(text):
    if text == '':
        return 0
    n = text.count('\n')
    return n if text.endswith('\n') else n + 1


def search_hits(text):
    body = text.strip()
    if body == '':
        return None
    found = re.match(r'^Found (\d+) ', body)
    if found:
        return int(found.group(1))
    if re.match(r'^No (?:files|matches) found', body, re.I):
        return 0
    lines = [l for l in body.split('\n') if l.strip() != '' and not l.startswith('(')]
    counts = [re.search(r':(\d+)$', l) for l in lines]
    if counts and all(counts):
        return sum(int(m.group(1)) for m in counts)
    return len(lines)


def file_ops_from_tool(tool, args, result, is_error, at, step, tool_use_id, cwd):
    args = rec(args) or {}
    base = {'at': at, 'step': step, 'tool': tool, 'toolUseId': tool_use_id}
    if is_error:
        base['isError'] = True
    path = s_(args.get('file_path'))

    def op(p, kind, **extra):
        d = dict(base, path=p, op=kind)
        d.update(extra)
        return [d]

    if tool == 'Read':
        return op(path, 'image' if IMAGE_EXT.search(path) else 'read') if path else []
    if tool == 'Write':
        return op(path, 'write', added=lines_of(s_(args.get('content')))) if path else []
    if tool == 'Edit':
        return op(path, 'edit', added=lines_of(s_(args.get('new_string'))), removed=lines_of(s_(args.get('old_string')))) if path else []
    if tool == 'MultiEdit':
        edits = [e for e in a_(args.get('edits')) if isinstance(e, dict)]
        added = sum(lines_of(s_(e.get('new_string'))) for e in edits)
        removed = sum(lines_of(s_(e.get('old_string'))) for e in edits)
        return op(path, 'edit', added=added, removed=removed) if path else []
    if tool == 'NotebookEdit':
        nb = s_(args.get('notebook_path')) or path
        added = 0 if args.get('edit_mode') == 'delete' else lines_of(s_(args.get('new_source')))
        return op(nb, 'edit', added=added, removed=0) if nb else []
    if tool in ('Grep', 'Glob'):
        hits = None if is_error or result is None else search_hits(result)
        return op(s_(args.get('path')) or cwd, 'search', **({'hits': hits} if hits is not None else {}))
    return []


def command_from_tool(args, result, is_error, at, step, tool_use_id, duration_ms=None):
    args = rec(args) or {}
    command = s_(args.get('command'))
    m = None if result is None else re.search(r'Exit code (\d+)', result)
    exit_code = None if m is None else int(m.group(1))
    if result is None:
        status = 'background' if args.get('run_in_background') is True else 'running'
    elif is_error and DENIED.search(result):
        status = 'denied'
    elif args.get('run_in_background') is True or 'Command running in background' in result or 'moved to the background' in result:
        status = 'background'
    elif is_error or (exit_code is not None and exit_code != 0):
        status = 'failed'
    else:
        status = 'ok'
    out = {'at': at, 'step': step, 'toolUseId': tool_use_id, 'command': js_slice(strip_controls(command), COMMAND_CHARS)}
    if s_(args.get('description')):
        out['description'] = js_slice(strip_controls(args['description']), DESCRIPTION_CHARS)
    out['program'] = head_program(command)
    if duration_ms is not None:
        out['durationMs'] = duration_ms
    out['status'] = status
    if exit_code is not None:
        out['exitCode'] = exit_code
    preview = strip_controls(result or '').strip()
    if preview:
        out['outputPreview'] = js_slice(preview, OUTPUT_PREVIEW_CHARS)
    return out


CONTROL_RE = re.compile('\x1b\\[[0-?]*[ -/]*[@-~]|\x1b[@-_]|[\x00-\x08\x0b-\x1f\x7f-\x9f]')


def strip_controls(text):
    # Same rule as model.ts stripControls: a pane refuses these characters
    return CONTROL_RE.sub('', text.replace('\r\n', '\n').replace('\r', '\n'))


# ---------------------------------------------------------------------------------------------
# Labels (backfill.ts)

ENV_LABEL = '注入：环境信息'
INSTRUCTIONS_LABEL = '注入：CLAUDE.md 等指令文件'
INJECT_LABEL = {
    'instructions': INSTRUCTIONS_LABEL,
    'nested_memory': INSTRUCTIONS_LABEL,
    'skill_listing': '注入：技能列表',
    'deferred_tools_delta': '注入：按需工具列表',
    'agent_listing_delta': '注入：Agent 列表',
    'mcp_instructions_delta': '注入：MCP 服务器说明',
    'hook_additional_context': '注入：Hook 上下文',
    'date': ENV_LABEL,
    'environment': ENV_LABEL,
    'language': ENV_LABEL,
    'model': ENV_LABEL,
    'file': '注入：文件内容',
    'compact_file_reference': '注入：文件内容',
    'edited_text_file': '注入：文件变更提醒',
}
MODE_ATTACHMENT = {
    'ultra_effort_enter': '模式：进入超强推理（ultra effort）',
    'ultra_effort_exit': '模式：退出超强推理（ultra effort）',
    'plan_mode': '模式：进入计划模式',
    'plan_mode_exit': '模式：退出计划模式',
}
INPUT_LABEL = {
    'instructions': 'CLAUDE.md',
    'nested_memory': 'CLAUDE.md',
    'skill_listing': '技能列表',
    'invoked_skills': '技能正文',
    'deferred_tools_delta': '按需工具',
    'agent_listing_delta': 'Agent 列表',
    'mcp_instructions_delta': 'MCP 说明',
    'hook_additional_context': 'Hook 上下文',
    'date': '环境信息',
    'environment': '环境信息',
    'language': '环境信息',
    'model': '环境信息',
    'file': '文件',
    'compact_file_reference': '文件',
    'edited_text_file': '文件变更',
    'queued_command': '排队消息',
    'total_tokens_reminder': 'Token 余量',
    'ultra_effort_enter': '模式提醒',
    'ultra_effort_exit': '模式提醒',
    'plan_mode': '模式提醒',
    'plan_mode_exit': '模式提醒',
}
MODE_LABEL = {'normal': '普通', 'plan': '计划模式'}
PERMISSION_LABEL = {
    'default': '默认',
    'plan': '计划模式',
    'acceptEdits': '自动接受编辑',
    'bypassPermissions': '跳过权限确认',
    'auto': '自动',
    'dontAsk': '不再询问',
}
SKILL_PATH = re.compile(r'^\s*Base directory for this skill:\s*(\S+)')
TASK_RE = re.compile(r'<task-notification>([\s\S]*?)</task-notification>')


def ts_of(row):
    t = row.get('timestamp')
    if not isinstance(t, str):
        return None
    try:
        return int(datetime.datetime.fromisoformat(t.replace('Z', '+00:00')).timestamp() * 1000)
    except ValueError:
        return None


def one_line(text, limit):
    return js_slice(re.sub(r'\s+', ' ', text).strip(), limit)


def tag_value(body, tag):
    m = re.search('<%s>([^<]*)</%s>' % (tag, tag), body)
    return m.group(1).strip() if m else ''


def is_block(v):
    return isinstance(v, dict) and isinstance(v.get('type'), str)


def empty_parts():
    return {c: 0 for c in CATS}


def count_detail(added, removed):
    parts = [p for p in ('+%d' % added if added > 0 else '', '−%d' % removed if removed > 0 else '') if p]
    return ' '.join(parts) or None


def inject_detail(kind, att):
    if kind in ('instructions', 'nested_memory'):
        return ', '.join(s_(rec(f).get('path')) for f in a_(att.get('files')) if rec(f) and s_(f.get('path'))) or s_(att.get('path')) or None
    if kind == 'skill_listing':
        n = n_(att.get('skillCount')) or len(a_(att.get('names')))
        return '%d 个技能' % n if n > 0 else None
    if kind == 'deferred_tools_delta':
        return count_detail(len(a_(att.get('addedNames'))), len(a_(att.get('removedNames'))))
    if kind == 'agent_listing_delta':
        return count_detail(len(a_(att.get('addedTypes'))), len(a_(att.get('removedTypes'))))
    if kind == 'mcp_instructions_delta':
        return ', '.join(x for x in a_(att.get('addedNames')) if isinstance(x, str)) or None
    if kind == 'hook_additional_context':
        return s_(att.get('hookName')) or None
    if kind in ('file', 'compact_file_reference', 'edited_text_file'):
        return s_(att.get('displayPath')) or s_(att.get('filename')) or None
    return None


def measure_shape(shape):
    if not isinstance(shape, dict):
        return None
    system = sum(estimate_tokens(s_(rec(b).get('text')) if rec(b) else '', 'system') for b in a_(shape.get('system')))
    tools = a_(shape.get('tools'))
    return {'system': system, 'tools': estimate_tokens(js_json(tools), 'tools') if tools else 0}


def tool_schemas(shape):
    # Per-tool sizes for the context browser, as backfill.ts toolSchemasFromTranscript gives them
    out = []
    for t in a_(shape.get('tools')) if isinstance(shape, dict) else []:
        tool = rec(t)
        name = s_(tool.get('name')) if tool else ''
        if not name:
            continue
        out.append({
            'name': name,
            'description': s_(tool.get('description'))[:4000],
            'tokens': estimate_tokens(js_json(tool), 'tools'),
            'source': 'mcp' if name.startswith('mcp__') else 'builtin',
        })
    return out


# ---------------------------------------------------------------------------------------------
# Parser (backfill.ts parseTranscript)

class Parser:
    def __init__(self, max_steps, keep_all=False):
        self.max_steps = max_steps
        # --summary needs every step and span; the ledger keeps the newest within the caps
        self.keep_all = keep_all
        self.step_count = 0
        # what the oldest steps leave once dropped from memory: their spans and answer count
        self.old_spans = []
        self.old_answers = 0
        self.totals = {'input': 0, 'cacheRead': 0, 'cacheWrite': 0, 'output': 0, 'thinking': 0}
        self.session_id = ''
        self.cwd = ''
        self.entrypoint = ''
        self.seen = set()
        self.requests = {}
        self.request_shape = {}
        self.shapes = {}
        self.drafts = {}
        self.order = []
        self.uses = {}
        self.agent_keys = {}
        self.agents = {}
        self.running = empty_parts()
        self.by_uuid = {}
        self.shape = None
        self.want_schemas = False
        self.schemas = []
        self.listing = 0
        self.memory = 0
        self.skill_names = set()
        self.skill_command = None
        self.turn = 0
        self.human_inputs = 0
        self.first_ts = 0
        self.last_ts = 0
        self.max_ts = 0
        self.inputs = {}
        self.mode_row = ''
        self.permission_mode = ''
        self.title = ''
        self.events = []
        self.tool_spans = []
        self.file_ops = []
        self.commands = []
        self.tool_tally = {}
        self.skill_loads = []
        self.prompts = []
        self.cost_usd = None

    # -- helpers

    def next_step(self):
        return 1 + self.step_count

    def add_tokens(self, uuid, cat, tokens):
        if not tokens > 0:
            return
        self.running[cat] += tokens
        if uuid:
            self.by_uuid.setdefault(uuid, []).append((cat, tokens))

    def note_input(self, label):
        self.inputs[label] = self.inputs.get(label, 0) + 1

    def add_skill(self, name):
        if name and name not in self.skill_loads:
            self.skill_loads.append(name)

    def push_event(self, kind, at, label, tokens, detail=None):
        step = self.next_step()
        turn = max(1, self.turn)
        last = self.events[-1] if self.events else None
        if last and last['kind'] == kind and last['label'] == label and last['step'] == step and last['turn'] == turn:
            last['tokens'] += tokens
            return
        e = {'kind': kind, 'at': at, 'turn': turn, 'step': step, 'label': label, 'tokens': tokens}
        if detail:
            e['detail'] = js_slice(detail, DETAIL_CHARS)
        self.events.append(e)
        # constant memory: keep a margin over the cap, cut again at the end
        if not self.keep_all and len(self.events) > 2 * LIMITS['events']:
            del self.events[:LIMITS['events']]

    # -- rows

    def visit(self, row):
        if row.get('isSidechain') is True:
            return
        uuid = s_(row.get('uuid'))
        if uuid:
            if uuid in self.seen:
                return
            self.seen.add(uuid)
        ts = ts_of(row)
        if ts is not None:
            if self.first_ts == 0:
                self.first_ts = ts
            self.max_ts = max(self.max_ts, ts)
        if not self.cwd and isinstance(row.get('cwd'), str):
            self.cwd = row['cwd']
        if not self.session_id and isinstance(row.get('sessionId'), str):
            self.session_id = row['sessionId']
        if not self.entrypoint and isinstance(row.get('entrypoint'), str):
            self.entrypoint = row['entrypoint']
        at = ts if ts is not None else self.last_ts
        t = row.get('type')
        if t == 'api-request':
            if ts is not None:
                self.requests[s_(row.get('id'))] = ts
            if s_(row.get('shapeHash')):
                self.request_shape[s_(row.get('id'))] = s_(row.get('shapeHash'))
        elif t == 'api-request-shape':
            measured = measure_shape(row.get('shape'))
            self.shape = measured or self.shape
            if measured and s_(row.get('shapeHash')):
                self.shapes[s_(row.get('shapeHash'))] = measured
            if self.want_schemas:
                self.schemas = tool_schemas(row.get('shape')) or self.schemas
        elif t in ('custom-title', 'agent-name'):
            self.title = s_(row.get('customTitle')) or s_(row.get('agentName')) or self.title
        elif t == 'mode':
            self.on_mode_row(s_(row.get('mode')))
        elif t == 'cost-state':
            if n_(row.get('totalCostUSD')) > 0:
                self.cost_usd = row['totalCostUSD']
        elif t == 'system':
            if row.get('subtype') == 'compact_boundary':
                self.on_compact(row, at)
        elif t == 'attachment':
            self.on_attachment(row, at)
        elif t == 'user':
            self.on_user(row, at)
        elif t == 'assistant':
            self.on_assistant(row, at)
        if ts is not None:
            self.last_ts = ts

    def on_mode_row(self, mode):
        if not mode:
            return
        if self.mode_row and mode != self.mode_row:
            self.push_event('mode', self.last_ts, '模式：' + MODE_LABEL.get(mode, mode), 0)
        self.mode_row = mode

    def note_permission_mode(self, mode, at):
        if not mode:
            return
        if self.permission_mode and mode != self.permission_mode:
            self.push_event('mode', at, '权限模式：' + PERMISSION_LABEL.get(mode, mode), 0)
        self.permission_mode = mode

    def on_compact(self, row, at):
        meta = rec(row.get('compactMetadata')) or {}
        pre = n_(meta.get('preTokens'))
        post = n_(meta.get('postTokens'))
        label = '上下文已压缩（%s → %s）' % (fmt_wan(pre), fmt_wan(post)) if pre > 0 else '上下文已压缩'
        trigger = s_(meta.get('trigger'))
        detail = '自动触发' if trigger == 'auto' else '手动触发' if trigger == 'manual' else None
        self.push_event('compact', at, label, -max(0, pre - post) if pre > 0 else 0, detail)
        kept = rec(meta.get('preservedMessages')) or {}
        self.running = empty_parts()
        for u in a_(kept.get('allUuids') if kept.get('allUuids') is not None else kept.get('uuids')):
            for cat, tokens in self.by_uuid.get(s_(u), []):
                self.running[cat] += tokens
        # rows before a boundary are never preserved by a later one
        self.by_uuid = {}
        self.listing = 0
        self.memory = 0

    def on_attachment(self, row, at):
        att = rec(row.get('attachment'))
        rendered = a_(row.get('rendered'))
        if att is None or not rendered:
            return
        kind = s_(att.get('type'))
        text = '\n'.join(s_(r.get('content')) if isinstance(r, dict) else '' for r in rendered)
        tokens = estimate_tokens(text)
        self.add_tokens(s_(row.get('uuid')), 'skill' if kind in SKILL_ATTACHMENTS else 'inject', tokens)
        notice = kind == 'queued_command' and '<task-notification>' in s_(att.get('prompt'))
        self.note_input('任务通知' if notice else INPUT_LABEL.get(kind, kind))
        if kind == 'skill_listing':
            self.listing += tokens
            for name in a_(att.get('names')):
                if isinstance(name, str):
                    self.skill_names.add(name)
        if kind in ('instructions', 'nested_memory'):
            self.memory += tokens
        if kind == 'invoked_skills':
            for sk in a_(att.get('skills')):
                sk = rec(sk) or {}
                name = s_(sk.get('name'))
                self.add_skill(name)
                self.push_event('inject', at, '技能：' + name, estimate_tokens(s_(sk.get('content'))))
        elif kind == 'queued_command':
            if notice:
                self.on_task_notification(s_(att.get('prompt')), at)
            elif (rec(att.get('origin')) or {}).get('kind') == 'human':
                self.human_inputs += 1
        elif kind in MODE_ATTACHMENT:
            self.push_event('mode', at, MODE_ATTACHMENT[kind], tokens)
        elif kind in INJECT_LABEL:
            self.push_event('inject', at, INJECT_LABEL[kind], tokens, inject_detail(kind, att))

    def on_user(self, row, at):
        content = (rec(row.get('message')) or {}).get('content')
        blocks = [{'type': 'text', 'text': content}] if isinstance(content, str) else [b for b in a_(content) if is_block(b)]
        if not blocks:
            return
        self.note_permission_mode(s_(row.get('permissionMode')), at)
        uuid = s_(row.get('uuid'))
        source = self.uses.get(s_(row.get('sourceToolUseID')))
        text = '\n'.join(s_(b.get('text')) if b['type'] == 'text' else '' for b in blocks)
        is_meta = row.get('isMeta') is True
        invoked = ''
        if self.skill_command is not None and is_meta and s_(row.get('parentUuid')) == self.skill_command[0]:
            invoked = self.skill_command[1]
        self.skill_command = self.skill_command_of(is_meta, text, uuid)
        is_summary = row.get('isCompactSummary') is True
        typed = self.is_typed_prompt(is_meta, is_summary, blocks, text)
        if typed:
            self.turn += 1
            self.human_inputs += 1
            self.prompts.append({'turn': self.turn, 'at': at, 'text': js_slice(text.strip(), PROMPT_CHARS)})
            if len(self.prompts) > 2 * PROMPTS_MAX:
                del self.prompts[:PROMPTS_MAX]
            self.note_input('用户消息')
        from_skill = (source is not None and source['name'] == 'Skill') or invoked != ''
        text_tokens = 0
        for block in blocks:
            tool_name = self.uses[s_(block.get('tool_use_id'))]['name'] if block['type'] == 'tool_result' and s_(block.get('tool_use_id')) in self.uses else None
            cat = classify_user_block(block, is_meta, is_summary, from_skill, self.skill_names, tool_name)
            tokens = 0 if cat is None else block_tokens(block)
            if cat is not None:
                self.add_tokens(uuid, cat, tokens)
            if block['type'] == 'tool_result':
                self.note_input(tool_name or '工具结果')
                self.on_tool_result(row, block, at)
            else:
                text_tokens += tokens
        if is_summary:
            self.note_input('压缩摘要')
        elif is_meta and (from_skill or is_skill_body(text)):
            self.on_skill_body(text, source, text_tokens, at, invoked)
        elif not typed and text.strip():
            self.note_input('系统提醒')
        if '<task-notification>' in text:
            self.on_task_notification(text, at)

    @staticmethod
    def is_typed_prompt(is_meta, is_summary, blocks, text):
        if is_meta or is_summary or any(b['type'] == 'tool_result' for b in blocks):
            return False
        body = text.strip()
        if body == '':
            return any(b['type'] == 'image' for b in blocks)
        return machine_tag(body) is None and not body.startswith('[Request interrupted')

    def skill_command_of(self, is_meta, text, uuid):
        # A meta row naming a skill as a slash command; its body is the next meta row
        if not is_meta:
            return None
        m = re.search(r'<command-name>\s*(/?)([^<\s]+)\s*</command-name>', text)
        if m is None:
            return None
        name = m.group(2).lstrip('/')
        is_skill = (name in self.skill_names) if self.skill_names else (m.group(1) == '' or '<skill-format>' in text)
        return (uuid, name) if is_skill and name else None

    def on_skill_body(self, text, source, tokens, at, invoked=''):
        from_tool = s_((rec(source['input']) or {}).get('skill')) if source else ''
        m = SKILL_PATH.match(text)
        path = m.group(1) if m else ''
        name = from_tool or invoked or path.rstrip('/').split('/')[-1] or '技能'
        self.add_skill(name)
        self.note_input('技能：' + name)
        self.push_event('inject', at, '技能：' + name, tokens)

    def on_tool_result(self, row, block, at):
        tid = s_(block.get('tool_use_id'))
        use = self.uses.get(tid)
        if use is None or use['done']:
            return
        use['done'] = True
        is_error = block.get('is_error') is True
        text = tool_result_text(block)
        if at > use['at']:
            self.tool_spans.append({'kind': 'tool', 'start': use['at'], 'end': at, 'step': use['step']})
        if use['name'] == 'Bash':
            self.commands.append(command_from_tool(use['input'], text, is_error, use['at'], use['step'], tid, max(0, at - use['at'])))
        else:
            self.file_ops.extend(file_ops_from_tool(use['name'], use['input'], text, is_error, use['at'], use['step'], tid, self.cwd))
        if use['name'] == 'AskUserQuestion' and not is_error:
            self.human_inputs += 1
        if use['name'] in ('Agent', 'Task'):
            self.on_agent_result(tid, rec(row.get('toolUseResult')), is_error, at)
        # a finished call's input is not read again, but a Skill's names the skill body that follows
        if use['name'] != 'Skill':
            use['input'] = None
        self.trim_lists()

    def trim_lists(self):
        if self.keep_all:
            return
        for attr, cap in (('file_ops', LIMITS['fileOps']), ('commands', LIMITS['commands']), ('tool_spans', LIMITS['spans'])):
            lst = getattr(self, attr)
            if len(lst) > 2 * cap:
                del lst[:cap]

    def on_agent_result(self, tid, result, is_error, at):
        key = self.agent_keys.get(tid)
        agent = self.agents.get(key) if key else None
        if agent is None:
            return
        result = result or {}
        status = s_(result.get('status'))
        agent['status'] = 'failed' if is_error else 'running' if status == 'async_launched' else status or 'completed'
        if agent['status'] != 'running':
            agent['endedAt'] = at
        usage = rec(result.get('usage'))
        if usage is not None:
            agent['prompt'] = n_(usage.get('input_tokens')) + n_(usage.get('cache_read_input_tokens')) + n_(usage.get('cache_creation_input_tokens'))
            agent['output'] = n_(usage.get('output_tokens'))
        if n_(result.get('totalTokens')) > 0:
            agent['lastPrompt'] = result['totalTokens']
        agent_id = s_(result.get('agentId'))
        if agent_id and agent_id != key:
            del self.agents[key]
            agent['id'] = agent_id
            self.agents[agent_id] = agent
            self.agent_keys[tid] = agent_id

    def on_task_notification(self, text, at):
        for m in TASK_RE.finditer(text):
            body = m.group(1)
            key = self.agent_keys.get(tag_value(body, 'tool-use-id'))
            agent = self.agents.get(key) if key else None
            if agent is None:
                continue
            agent['status'] = tag_value(body, 'status') or agent['status']
            agent['endedAt'] = at
            try:
                tokens = int(tag_value(body, 'subagent_tokens'))
            except ValueError:
                tokens = 0
            if tokens > 0:
                agent['lastPrompt'] = tokens

    def on_assistant(self, row, at):
        msg = rec(row.get('message'))
        usage = rec(msg.get('usage')) if msg else None
        if msg is None or usage is None or msg.get('model') == '<synthetic>':
            return
        mid = s_(msg.get('id')) or s_(row.get('uuid'))
        draft = self.drafts.get(mid)
        if draft is None:
            draft = self.open_step(row, msg, usage, mid, at)
        index = row.get('apiBlockIndex')
        if isinstance(index, int) and not isinstance(index, bool):
            if index in draft['blocks']:
                return
            draft['blocks'].add(index)
        reason = s_(msg.get('stop_reason'))
        if reason:
            draft['step']['stopReason'] = reason
        for block in a_(msg.get('content')):
            if is_block(block):
                self.add_assistant_block(draft, block, s_(row.get('uuid')), at)

    def fixed_rows(self, prompt, request_ref=''):
        # The shape the request itself was sent with, else the latest one seen
        shape = self.shapes.get(self.request_shape.get(request_ref, '')) or self.shape
        if shape is not None:
            return {'system': shape['system'], 'tools': shape['tools']}
        gap = max(0, prompt - sum(self.running.values()))
        system = js_round(gap * SYSTEM_SHARE)
        return {'system': system, 'tools': gap - system}

    def open_step(self, row, msg, usage, mid, at):
        ref = s_(row.get('requestRef'))
        start = self.requests.get(ref, self.last_ts if self.last_ts > 0 else at)
        inp = n_(usage.get('input_tokens'))
        cache_read = n_(usage.get('cache_read_input_tokens'))
        cache_write = n_(usage.get('cache_creation_input_tokens'))
        prompt = inp + cache_read + cache_write
        thinking = n_((rec(usage.get('output_tokens_details')) or {}).get('thinking_tokens'))
        model = s_(msg.get('model'))
        effort = s_(row.get('effort'))
        inputs = [('%s ×%d' % (k, v) if v > 1 else k) for k, v in list(self.inputs.items())[:INPUTS_MAX]]
        prev = self.order[-1]['step'] if self.order else None
        if prev is not None and model and prev['model'] != model:
            self.push_event('switch', start, '模型切换 %s → %s' % (prev['model'], model), 0)
        if prev is not None and prev.get('effort') and effort and prev['effort'] != effort:
            self.push_event('mode', start, '推理强度 %s → %s' % (prev['effort'], effort), 0)
        step = {'id': ref or mid, 'turn': max(1, self.turn), 'step': self.next_step(), 'at': start, 'model': model}
        if effort:
            step['effort'] = effort
        step.update({
            'parts': anchor_parts(self.running, prompt, self.fixed_rows(prompt, ref)),
            'prompt': prompt, 'input': inp, 'cacheRead': cache_read, 'cacheWrite': cache_write,
            'output': n_(usage.get('output_tokens')),
        })
        if thinking > 0:
            step['thinkingTokens'] = thinking
        step['tools'] = []
        if inputs:
            step['inputs'] = inputs
        step['source'] = 'backfill'
        self.inputs = {}
        draft = {'step': step, 'firstTs': at, 'lastBlockTs': at, 'thinkFirst': n_(row.get('thinkingDurationMs')),
                 'blocks': set(), 'answer': ''}
        self.drafts[mid] = draft
        self.order.append(draft)
        self.step_count += 1
        for k, v in (('input', inp), ('cacheRead', cache_read), ('cacheWrite', cache_write),
                     ('output', step['output']), ('thinking', thinking)):
            self.totals[k] += v
        if not self.keep_all and len(self.order) > 2 * self.max_steps:
            old = [close_step(x) for x in self.order[:self.max_steps]]
            del self.order[:self.max_steps]
            self.old_answers += sum(1 for x in old if 'answerPreview' in x)
            self.old_spans = (self.old_spans + spans_of_steps(old))[-LIMITS['spans']:]
        # only the newest responses can still get rows; older drafts are final
        if len(self.drafts) > 64:
            for old in list(self.drafts)[:32]:
                del self.drafts[old]
        return draft

    def add_assistant_block(self, d, block, uuid, at):
        d['lastBlockTs'] = max(d['lastBlockTs'], at)
        t = block['type']
        if t in ('thinking', 'redacted_thinking'):
            return
        self.add_tokens(uuid, 'assistant', block_tokens(block))
        step = d['step']
        if t == 'text':
            text = s_(block.get('text'))
            step['answerChars'] = step.get('answerChars', 0) + js_len(text)
            if js_len(d['answer']) < LIMITS['previewChars'] and text.strip():
                d['answer'] += ' ' + js_slice(text, LIMITS['previewChars'])
        elif t == 'tool_use':
            self.on_tool_use(d, block, at)

    def on_tool_use(self, d, block, at):
        name = s_(block.get('name'))
        tid = s_(block.get('id'))
        args = rec(block.get('input')) or {}
        step = d['step']
        if len(step['tools']) < STEP_TOOLS_MAX:
            step['tools'].append(name)
        step['argsChars'] = step.get('argsChars', 0) + js_len(name) + js_len(js_json(block.get('input') or {}))
        self.tool_tally[name] = self.tool_tally.get(name, 0) + 1
        self.uses[tid] = {'name': name, 'input': block.get('input'), 'at': at, 'step': step['step'], 'done': False}
        if name == 'Skill':
            self.add_skill(s_(args.get('skill')))
        if name in ('Agent', 'Task'):
            self.agent_keys[tid] = tid
            self.agents[tid] = {'id': tid, 'type': s_(args.get('subagent_type')) or 'general-purpose',
                                'description': s_(args.get('description')), 'status': 'running', 'steps': 0,
                                'prompt': 0, 'output': 0, 'lastPrompt': 0, 'startedAt': at}

# ---------------------------------------------------------------------------------------------
# Ledger (backfill.ts finish)

def close_step(d):
    s = dict(d['step'])
    to_first = max(0, d['firstTs'] - s['at'])
    think = d['thinkFirst'] if 0 < d['thinkFirst'] <= to_first else 0
    gen = max(0, d['lastBlockTs'] - d['firstTs'])
    s['ttftMs'] = to_first - think
    if think > 0:
        s['thinkMs'] = think
    if gen > 0:
        s['textMs'] = gen
    s['durationMs'] = max(0, d['lastBlockTs'] - s['at'])
    answer = one_line(d['answer'], LIMITS['previewChars'])
    if answer:
        s['answerPreview'] = answer
    return s


def spans_of_steps(steps):
    # model.ts spansFromSteps
    out = []
    for s in steps:
        if not s['at'] > 0 or 'ttftMs' not in s:
            continue
        t = s['at'] + max(0, s['ttftMs'])
        out.append({'kind': 'ttft', 'start': s['at'], 'end': t, 'step': s['step']})
        split = [('think', s.get('thinkMs', 0)), ('text', s.get('textMs', 0)), ('args', s.get('argsMs', 0))]
        if not any(ms > 0 for _, ms in split):
            split = [('text', max(0, s.get('durationMs', 0) - max(0, s['ttftMs'])))]
        for kind, ms in split:
            if ms > 0:
                out.append({'kind': kind, 'start': t, 'end': t + ms, 'step': s['step']})
                t += ms
    return out


def merge_spans(spans, cap):
    # model.ts mergeSpans
    out = []
    for sp in spans:
        if not sp['end'] > sp['start']:
            continue
        last = out[-1] if out else None
        if last and last['kind'] == sp['kind'] and last['step'] == sp['step'] and last['start'] <= sp['start'] <= last['end'] + SPAN_JOIN_MS:
            last['end'] = max(last['end'], sp['end'])
        else:
            out.append(dict(sp))
    return out[-cap:] if len(out) > cap else out


def pending_calls(p):
    for tid, use in p.uses.items():
        if use['done']:
            continue
        if use['name'] == 'Bash':
            p.commands.append(command_from_tool(use['input'], None, False, use['at'], use['step'], tid))
        else:
            p.file_ops.extend(file_ops_from_tool(use['name'], use['input'], None, False, use['at'], use['step'], tid, p.cwd))


def build_ledger(p):
    pending_calls(p)
    closed = [close_step(d) for d in p.order]
    steps = closed[-p.max_steps:] if len(closed) > p.max_steps else closed
    all_spans = p.old_spans + spans_of_steps(closed) + p.tool_spans
    all_spans.sort(key=lambda x: (x['start'], x['end']))
    ledger = {
        'v': 1,
        'sessionId': p.session_id,
        'startedAt': p.first_ts,
        'turns': max(p.turn, 1 if p.step_count > 0 else 0),
        'steps': steps,
        'droppedSteps': p.step_count - len(steps),
        'events': p.events[-LIMITS['events']:],
        'spans': merge_spans(all_spans, LIMITS['spans']),
        'toolTally': p.tool_tally,
        'skillLoads': p.skill_loads,
        'humanInputs': p.human_inputs,
        'answers': p.old_answers + sum(1 for s in closed if 'answerPreview' in s),
        'fileOps': sorted(p.file_ops, key=lambda x: x['at'])[-LIMITS['fileOps']:],
        'commands': sorted(p.commands, key=lambda x: x['at'])[-LIMITS['commands']:],
        'agents': p.agents,
        'totals': p.totals,
    }
    if p.shape is not None:
        fixed = empty_parts()
        fixed.update({'system': p.shape['system'], 'tools': p.shape['tools'], 'skill': p.listing, 'inject': p.memory})
        ledger['fixed'] = fixed
    ledger['prompts'] = p.prompts[-PROMPTS_MAX:]
    if p.title:
        ledger['title'] = p.title
    if p.cwd:
        ledger['cwd'] = p.cwd
    if closed:
        ledger['backfilledThrough'] = closed[-1]['id']
    ledger['updatedAt'] = p.max_ts
    return ledger


TRIM_ORDER = ('commands', 'fileOps', 'spans', 'events', 'steps')


def fit_output(ledger):
    # Drop the oldest of the long lists until the JSON fits OUTPUT_MAX (totals stay whole); steps
    # go last, each dropped one counted in droppedSteps
    text = js_json(ledger)
    while len(text.encode('utf-8')) > OUTPUT_MAX and any(ledger.get(k) for k in TRIM_ORDER):
        for key in TRIM_ORDER:
            n = len(ledger.get(key) or [])
            if n == 0:
                continue
            cut = max(1, n // 4)
            if key == 'steps':
                ledger['droppedSteps'] += cut
            del ledger[key][:cut]
            break
        text = js_json(ledger)
    return text


# ---------------------------------------------------------------------------------------------
# Summary for the insights importer (insights.ts summarize)

def local_day(ms):
    return datetime.datetime.fromtimestamp(ms / 1000).strftime('%Y-%m-%d')


def active_by_day(spans):
    out = {}
    cur = None
    for sp in sorted((x for x in spans if x['end'] > x['start']), key=lambda x: x['start']):
        if cur is not None and sp['start'] <= cur[1]:
            cur[1] = max(cur[1], sp['end'])
            continue
        if cur is not None:
            day = local_day(cur[0])
            out[day] = out.get(day, 0) + cur[1] - cur[0]
            if sp['start'] - cur[1] < IDLE_MIN_MS:
                day = local_day(cur[1])
                out[day] = out.get(day, 0) + sp['start'] - cur[1]
        cur = [sp['start'], sp['end']]
    if cur is not None:
        day = local_day(cur[0])
        out[day] = out.get(day, 0) + cur[1] - cur[0]
    return out


def build_summary(p):
    pending_calls(p)
    closed = [close_step(d) for d in p.order]
    spans = spans_of_steps(closed) + p.tool_spans
    days = {}
    for s in closed:
        if s['at'] > 0:
            d = days.setdefault(local_day(s['at']), {'tokens': 0, 'steps': 0, 'activeMs': 0})
            d['tokens'] += s['prompt'] + s['output']
            d['steps'] += 1
    for day, ms in active_by_day(spans).items():
        days.setdefault(day, {'tokens': 0, 'steps': 0, 'activeMs': 0})['activeMs'] += ms
    last = closed[-1] if closed else None
    first_at = closed[0]['at'] if closed else p.first_ts
    last_at = max(p.max_ts, last['at'] + last.get('durationMs', 0) if last else 0)
    cwd = p.cwd
    summary = {
        'sessionId': p.session_id,
        'title': p.title or (cwd.rstrip('/').split('/')[-1] if cwd else '') or p.session_id[:8],
        'cwd': cwd,
    }
    if p.entrypoint:
        summary['entrypoint'] = p.entrypoint
    summary.update({
        'firstAt': first_at,
        'lastAt': last_at,
        'turns': max(p.turn, 1 if closed else 0),
        'steps': len(closed),
        'toolCalls': sum(p.tool_tally.values()),
        'activeMs': sum(d['activeMs'] for d in days.values()),
        'totals': p.totals,
    })
    if p.cost_usd is not None:
        summary['costUsd'] = p.cost_usd
    summary.update({
        'context': last['prompt'] if last else 0,
        'window': 1_000_000 if any(s['prompt'] > 200_000 for s in closed) else 200_000,
        'parts': last['parts'] if last else empty_parts(),
        'days': days,
    })
    return summary


# ---------------------------------------------------------------------------------------------

def main(argv):
    path = None
    max_steps = LIMITS['steps']
    summary = False
    schemas = False
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == '--max-steps' and i + 1 < len(argv):
            max_steps = max(1, int(argv[i + 1]))
            i += 2
            continue
        if a == '--summary':
            summary = True
        elif a == '--schemas':
            schemas = True
        elif path is None:
            path = a
        i += 1
    if path is None:
        sys.stderr.write('usage: backfill.py <transcript.jsonl> [--max-steps N] [--summary | --schemas]\n')
        return 2
    p = Parser(max_steps, keep_all=summary)
    p.want_schemas = schemas
    with open(path, 'r', encoding='utf-8', errors='replace') as f:
        for line in f:
            # blobs are wire fragments the parser never reads
            if len(line) < 2 or line.startswith('{"type":"api-request-blob"'):
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if isinstance(row, dict):
                p.visit(row)
    if schemas:
        out = js_json(p.schemas)
    elif summary:
        out = js_json(build_summary(p))
    else:
        out = fit_output(build_ledger(p))
    sys.stdout.write(out)
    sys.stdout.write('\n')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
