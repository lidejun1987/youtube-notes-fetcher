# -*- coding: utf-8 -*-
"""
YouTube Notes Fetcher - Python 后端
通过 stdin 接收 JSON 参数，stdout 返回 JSON 结果
"""
import sys
import os
import re
import json
import io
from datetime import datetime

# 强制 stdout/stdin 使用 UTF-8，遇到非法字符替换而不报错
# 关键：stdin 默认在 Windows 上是 cp936/GBK，导致 JSON 中的中文路径被破坏
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')
sys.stdin = io.TextIOWrapper(sys.stdin.buffer, encoding='utf-8', errors='replace')

def respond(data):
    """输出 JSON 响应到 stdout"""
    output = json.dumps(data, ensure_ascii=False)
    # 清理 surrogate 字符
    output = output.encode('utf-8', errors='replace').decode('utf-8')
    print(output)
    sys.exit(0)

# 进度日志（用于长任务追踪）
PROGRESS_LOG = None
def log_progress(msg):
    """写入进度日志文件"""
    global PROGRESS_LOG
    if PROGRESS_LOG:
        try:
            with open(PROGRESS_LOG, 'a', encoding='utf-8') as f:
                f.write(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}\n")
        except Exception:
            pass

def error_response(msg, **kwargs):
    """错误响应"""
    response = {'success': False, 'error': str(msg)}
    response.update(kwargs)
    respond(response)

# ========== 工具函数 ==========

def sanitize_filename(name):
    """清理文件名中的非法字符"""
    name = re.sub(r'[\\/:*?"<>|]', '_', name)
    return name.strip()[:80]

def format_duration(seconds):
    if not seconds:
        return "未知"
    h = seconds // 3600
    m = (seconds % 3600) // 60
    s = seconds % 60
    return f"{h}h {m}m {s}s" if h else f"{m}m {s}s"

def format_date(date_str):
    if not date_str or len(date_str) != 8:
        return ""
    return f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:8]}"

def format_transcript(data):
    if not data:
        return "（无字幕）"
    lines = []
    for entry in data:
        m = int(entry['start'] // 60)
        s = int(entry['start'] % 60)
        lines.append(f"[{m:02d}:{s:02d}] {entry['text']}")
    return "\n".join(lines)

def extract_video_id(url):
    """从YouTube URL中提取视频ID"""
    patterns = [
        r'(?:v=|/v/|youtu\.be/|/embed/)([0-9A-Za-z_-]{11})',
        r'^([0-9A-Za-z_-]{11})$'
    ]
    for pattern in patterns:
        m = re.search(pattern, url)
        if m:
            return m.group(1)
    return None

def render_template(template, data):
    """简单变量替换"""
    result = template
    for key, value in data.items():
        result = result.replace('{{' + key + '}}', str(value))
    return result

# ========== 核心抓取逻辑 ==========

def setup_proxy(proxy):
    if proxy:
        os.environ['HTTP_PROXY'] = proxy
        os.environ['HTTPS_PROXY'] = proxy

def get_video_metadata(video_id, proxy=None):
    """获取视频元数据"""
    import yt_dlp
    ydl_opts = {'quiet': True, 'no_warnings': True}
    if proxy:
        ydl_opts['proxy'] = proxy
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
        return {
            'id': video_id,
            'title': info.get('title', ''),
            'description': info.get('description', ''),
            'upload_date': info.get('upload_date', ''),
            'duration': info.get('duration', 0),
            'view_count': info.get('view_count', 0),
            'channel': info.get('channel', ''),
            'uploader': info.get('uploader', ''),
        }

def get_transcript_via_ytdlp(video_id, languages, proxy=None, max_attempts=3):
    """用 yt-dlp 获取字幕（主方案，避开 youtube-transcript-api 的 IP 限流）

    包含分层重试：
    - metadata 提取失败：max_attempts 次（指数退避 2s/6s/18s）
    - 字幕 HTTP 下载失败：max_attempts 次（指数退避 5s/15s/45s）
    """
    import yt_dlp
    import tempfile
    import urllib.request
    import urllib.error
    import time

    cookies_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'cookies.txt')
    has_cookies = os.path.isfile(cookies_path)

    # 第一步：提取 metadata（带重试）
    ydl_opts = {
        'skip_download': True,
        'writesubtitles': False,
        'writeautomaticsub': False,
        'quiet': True,
        'no_warnings': True,
        'ignoreerrors': True,
    }
    if proxy:
        ydl_opts['proxy'] = proxy
    if has_cookies:
        ydl_opts['cookiefile'] = cookies_path

    info = None
    last_meta_err = None
    for attempt in range(max_attempts):
        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(f'https://www.youtube.com/watch?v={video_id}', download=False, process=False)
            if info:
                break
        except Exception as e:
            last_meta_err = e
        if attempt < max_attempts - 1:
            time.sleep(2 * (3 ** attempt))  # 2s, 6s, 18s

    if not info:
        return None

    # 拿出字幕轨道：优先手动字幕，再自动字幕
    subs_pool = info.get('subtitles') or {}
    auto_pool = info.get('automatic_captions') or {}

    sub_url = None
    for lang in languages:
        for entry in subs_pool.get(lang, []):
            if entry.get('ext') == 'json3':
                sub_url = entry.get('url'); break
        if sub_url: break
        for entry in auto_pool.get(lang, []):
            if entry.get('ext') == 'json3':
                sub_url = entry.get('url'); break
        if sub_url: break

    if not sub_url:
        return None

    # 第二步：直接 HTTP 下载字幕（带重试）
    if proxy:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({'http': proxy, 'https': proxy}))
    else:
        opener = urllib.request.build_opener()
    opener.addheaders = [
        ('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'),
        ('Accept-Language', 'en-US,en;q=0.9'),
    ]

    for attempt in range(max_attempts):
        try:
            with opener.open(sub_url, timeout=30) as resp:
                content = resp.read().decode('utf-8', errors='replace')
            with tempfile.NamedTemporaryFile('w', encoding='utf-8', suffix='.json3', delete=False) as f:
                f.write(content)
                tmp_path = f.name
            try:
                result = _parse_json3_subtitle(tmp_path)
                if result:
                    return result
                # 解析失败也算这次失败，进入重试
            finally:
                try: os.unlink(tmp_path)
                except Exception: pass
        except urllib.error.HTTPError as e:
            # 429/403/5xx 都重试，404 等无意义错误立即放弃
            if e.code in (404, 401):
                return None
        except Exception:
            pass

        if attempt < max_attempts - 1:
            time.sleep(5 * (3 ** attempt))  # 5s, 15s, 45s

    return None


def _parse_json3_subtitle(path):
    """解析 yt-dlp 输出的 json3 字幕格式为 [{start, text}, ...]"""
    try:
        with open(path, 'r', encoding='utf-8') as f:
            data = json.load(f)
        result = []
        for event in data.get('events', []):
            if 'segs' not in event:
                continue
            text = ''.join(s.get('utf8', '') for s in event['segs']).strip()
            if not text:
                continue
            start = event.get('tStartMs', 0) / 1000.0
            result.append({'start': start, 'text': text})
        return result if result else None
    except Exception:
        return None


def get_transcript(video_id, languages, proxy=None):
    """获取字幕：先用 yt-dlp（避开 IP 限流），失败回退到 youtube-transcript-api"""
    # 主方案：yt-dlp
    result = get_transcript_via_ytdlp(video_id, languages, proxy)
    if result:
        return result

    # 备选方案：youtube-transcript-api
    try:
        from youtube_transcript_api import YouTubeTranscriptApi
        api = YouTubeTranscriptApi()
        transcript_list = api.list(video_id)
        try:
            transcript = transcript_list.find_manually_created_transcript(languages)
        except:
            transcript = transcript_list.find_generated_transcript(languages)
        data = transcript.fetch()
        return [{'start': t.start, 'text': t.text} for t in data]
    except Exception:
        return None

def get_channel_videos(channel_url, max_videos, proxy=None):
    """获取频道视频列表
    max_videos: None 或 0 表示获取全部历史视频
    """
    import yt_dlp
    ydl_opts = {
        'extract_flat': True,
        'quiet': True,
        'no_warnings': True,
    }
    # max_videos 为 None / 0 / 负数 时不限制
    if max_videos and max_videos > 0:
        ydl_opts['playlistend'] = max_videos
    if proxy:
        ydl_opts['proxy'] = proxy
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(channel_url, download=False)
        return info.get('entries', [])

def file_exists_for_video(video_id, output_dir, sub_dir=None):
    """检查指定视频ID是否已经生成过笔记（按 video_id 在文件名匹配）"""
    target_dir = output_dir
    if sub_dir:
        target_dir = os.path.join(output_dir, sub_dir)
    if not os.path.isdir(target_dir):
        log_progress(f"    [check] dir not exist: {target_dir}")
        return False
    # 优先扫描笔记 frontmatter 中的 source 字段
    files_checked = 0
    for fname in os.listdir(target_dir):
        if not fname.endswith('.md'):
            continue
        files_checked += 1
        try:
            with open(os.path.join(target_dir, fname), 'r', encoding='utf-8') as f:
                head = f.read(2000)
            if video_id in head:
                log_progress(f"    [check] {video_id} matched in {fname[:40]}")
                return True
        except Exception as e:
            log_progress(f"    [check] read error {fname[:40]}: {e}")
            continue
    log_progress(f"    [check] {video_id} NOT FOUND in {files_checked} files of {target_dir}")
    return False

def ai_summarize(transcript_text, title, provider, api_key):
    """调用AI生成摘要"""
    # claude_cli 不需要 api_key
    if provider != 'claude_cli' and not api_key:
        return ""

    try:
        if provider == 'claude_cli':
            return _summarize_claude_cli(transcript_text, title)
        elif provider == 'claude':
            return _summarize_claude(transcript_text, title, api_key)
        elif provider == 'openai':
            return _summarize_openai(transcript_text, title, api_key)
    except Exception as e:
        return f"\n## AI 摘要（生成失败）\n\n错误：{e}\n"
    return ""


def _build_summary_prompt(transcript, title):
    """构建总结 prompt（共用）"""
    return f"""你是一位专业的内容笔记整理者。请阅读以下YouTube视频字幕，生成一份结构化的中文笔记。

视频标题：{title}

字幕内容（部分）：
{transcript[:15000]}

请直接输出以下结构（不要任何前言或解释）：
## AI 摘要

### 一句话总结


### 核心观点（3-5条）
1.
2.
3.

### 关键概念
-

### 实操要点
-

### 个人启发延伸
-
"""


def _summarize_claude_cli(transcript, title):
    """通过 Claude Code CLI 生成总结（无需 API key，用本机已登录账号）"""
    import subprocess
    import shutil

    cli = shutil.which('claude')
    if not cli:
        raise RuntimeError('未找到 claude CLI（Claude Code 未安装或未在 PATH 中）')

    prompt = _build_summary_prompt(transcript, title)

    # --bare 跳过 hooks/CLAUDE.md/插件等附加上下文，最快最纯净
    # -p 非交互打印模式
    proc = subprocess.run(
        [cli, '-p', '--bare'],
        input=prompt,
        capture_output=True,
        text=True,
        encoding='utf-8',
        errors='replace',
        timeout=180,  # 单次最多 3 分钟
    )

    if proc.returncode != 0:
        raise RuntimeError(f'claude CLI 退出码 {proc.returncode}: {proc.stderr[:500]}')

    output = (proc.stdout or '').strip()
    if not output:
        raise RuntimeError('claude CLI 返回空输出')

    return '\n' + output + '\n'


def _summarize_claude(transcript, title, api_key):
    import anthropic
    client = anthropic.Anthropic(api_key=api_key)
    prompt = f"""你是一位专业的内容笔记整理者。请阅读以下YouTube视频字幕，生成一份结构化的中文笔记。

视频标题：{title}

字幕内容（部分）：
{transcript[:15000]}

请按以下结构输出：
## AI 摘要

### 一句话总结


### 核心观点（3-5条）
1.
2.
3.

### 关键概念
-

### 实操要点
-

### 个人启发延伸
-
"""
    msg = client.messages.create(
        model="claude-sonnet-4-5",
        max_tokens=2000,
        messages=[{"role": "user", "content": prompt}]
    )
    return "\n" + msg.content[0].text + "\n"

def _summarize_openai(transcript, title, api_key):
    from openai import OpenAI
    client = OpenAI(api_key=api_key)
    prompt = f"""请为以下YouTube视频生成中文结构化笔记。
标题：{title}
字幕：{transcript[:15000]}

输出格式：
## AI 摘要

### 一句话总结
### 核心观点（3-5条）
### 关键概念
### 实操要点
### 个人启发"""
    response = client.chat.completions.create(
        model="gpt-4o-mini",
        messages=[{"role": "user", "content": prompt}],
        max_tokens=2000
    )
    return "\n" + response.choices[0].message.content + "\n"

def build_note(video, transcript_data, template, ai_summary_text=""):
    """根据模板生成笔记内容"""
    transcript_text = format_transcript(transcript_data)
    upload_date = format_date(video.get('upload_date', ''))
    duration = format_duration(video.get('duration', 0))
    view_count = video.get('view_count', 0)
    description = video.get('description', '')
    desc_short = description[:500] + '...' if len(description) > 500 else description

    data = {
        'title': video['title'],
        'url': f"https://youtube.com/watch?v={video['id']}",
        'author': video.get('uploader', '') or video.get('channel', ''),
        'upload_date': upload_date,
        'duration': duration,
        'view_count': f"{view_count:,}",
        'description': desc_short,
        'transcript': transcript_text,
        'ai_summary': ai_summary_text,
        'created': datetime.now().strftime('%Y-%m-%d'),
        'fetched_at': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
    }
    return render_template(template, data)

def save_note(video, transcript_data, template, output_dir, sub_dir=None,
              ai_summary=False, ai_provider='claude', ai_api_key=''):
    """保存笔记"""
    title = sanitize_filename(video['title'])
    upload_date = format_date(video.get('upload_date', ''))
    prefix = upload_date if upload_date else datetime.now().strftime('%Y-%m-%d')

    target_dir = output_dir
    if sub_dir:
        target_dir = os.path.join(output_dir, sub_dir)
    os.makedirs(target_dir, exist_ok=True)

    filename = os.path.join(target_dir, f"{prefix}_{title}.md")
    if os.path.exists(filename):
        return {'status': 'skip', 'path': filename}

    # AI 摘要
    ai_text = ""
    if ai_summary and ai_api_key and transcript_data:
        transcript_str = " ".join([t['text'] for t in transcript_data])
        ai_text = ai_summarize(transcript_str, video['title'], ai_provider, ai_api_key)

    content = build_note(video, transcript_data, template, ai_text)

    # 清理可能存在的 surrogate 字符（避免 UTF-8 编码失败）
    content = content.encode('utf-8', errors='replace').decode('utf-8')

    with open(filename, 'w', encoding='utf-8') as f:
        f.write(content)

    return {'status': 'saved', 'path': filename}

# ========== Action Handlers ==========

def action_fetch_video(args):
    """抓取单个视频"""
    url = args.get('url', '')
    video_id = extract_video_id(url)
    if not video_id:
        error_response(f'无效的 YouTube URL：{url}')

    setup_proxy(args.get('proxy'))

    try:
        metadata = get_video_metadata(video_id, args.get('proxy'))
        transcript = get_transcript(video_id, args.get('languages', ['en']), args.get('proxy'))

        result = save_note(
            metadata,
            transcript,
            args.get('template', ''),
            args.get('output_dir', ''),
            sub_dir=args.get('sub_dir'),
            ai_summary=args.get('ai_summary', False),
            ai_provider=args.get('ai_provider', 'claude'),
            ai_api_key=args.get('ai_api_key', '')
        )

        # 转换为 vault 内的相对路径
        rel_path = result['path'].replace('\\', '/')

        respond({
            'success': True,
            'title': metadata['title'],
            'status': result['status'],
            'file_path': rel_path
        })
    except Exception as e:
        import traceback
        error_response(str(e), traceback=traceback.format_exc())

def action_fetch_channel(args):
    """抓取频道视频
    支持：
      - max_videos = N：抓最新N个
      - max_videos = 0 / None：抓全部历史
      - incremental_only = True：跳过已存在的视频（增量更新模式）
      - stop_on_existing = True：遇到第一个已存在的视频就停止（最快的增量模式，适合定期检查）
    """
    global PROGRESS_LOG
    PROGRESS_LOG = args.get('progress_log')

    channel_url = args.get('channel_url', '')
    channel_name = args.get('channel_name', 'Unknown')
    max_videos = args.get('max_videos', 5)
    incremental_only = args.get('incremental_only', False)
    stop_on_existing = args.get('stop_on_existing', False)
    output_dir = args.get('output_dir', '')

    setup_proxy(args.get('proxy'))
    log_progress(f"=== 开始抓取频道：{channel_name} ===")
    log_progress(f"模式：max={max_videos} incremental={incremental_only} stop_on_existing={stop_on_existing}")

    try:
        log_progress("正在获取频道视频列表...")
        # 获取视频列表（支持全量）
        videos = get_channel_videos(
            channel_url,
            max_videos if max_videos and max_videos > 0 else None,
            args.get('proxy')
        )
        total = len(videos)
        log_progress(f"列表获取完成，共 {total} 个视频")

        saved, skipped, failed = 0, 0, 0
        details = []
        stopped_early = False

        for idx, v in enumerate(videos):
            vid = v.get('id', '')
            vtitle = v.get('title', vid)
            log_progress(f"[{idx+1}/{total}] {vtitle[:60]}")

            # 增量检测：先用快速文件名扫描判断
            if (incremental_only or stop_on_existing) and file_exists_for_video(vid, output_dir, channel_name):
                skipped += 1
                details.append({'title': vtitle, 'status': 'skip', 'reason': 'already_exists'})
                log_progress(f"  -> SKIP (已存在)")
                # 频道视频默认按时间倒序排列，遇到已存在视频就可以停止
                if stop_on_existing:
                    stopped_early = True
                    log_progress(f"  -> 提前终止（stop_on_existing）")
                    break
                continue

            try:
                metadata = get_video_metadata(vid, args.get('proxy'))
                transcript = get_transcript(vid, args.get('languages', ['en']), args.get('proxy'))
                result = save_note(
                    metadata,
                    transcript,
                    args.get('template', ''),
                    output_dir,
                    sub_dir=channel_name,
                    ai_summary=args.get('ai_summary', False),
                    ai_provider=args.get('ai_provider', 'claude'),
                    ai_api_key=args.get('ai_api_key', '')
                )
                if result['status'] == 'saved':
                    saved += 1
                    log_progress(f"  -> SAVED ({saved}/{total - skipped - failed})")
                elif result['status'] == 'skip':
                    skipped += 1
                    log_progress(f"  -> SKIP (file exists)")
                details.append({'title': metadata['title'], 'status': result['status']})
            except Exception as e:
                failed += 1
                log_progress(f"  -> FAILED: {str(e)[:100]}")
                details.append({'title': vtitle, 'status': 'failed', 'error': str(e)})

        log_progress(f"=== 完成！saved={saved} skipped={skipped} failed={failed} ===")
        respond({
            'success': True,
            'channel': channel_name,
            'total': total,
            'processed': saved + skipped + failed,
            'saved': saved,
            'skipped': skipped,
            'failed': failed,
            'stopped_early': stopped_early,
            'details': details
        })
    except Exception as e:
        import traceback
        log_progress(f"FATAL: {e}")
        error_response(str(e), traceback=traceback.format_exc())

def action_list_channel(args):
    """获取频道视频列表（不下载）"""
    channel_url = args.get('channel_url', '')
    max_videos = args.get('max_videos', None)
    setup_proxy(args.get('proxy'))
    try:
        videos = get_channel_videos(channel_url, max_videos, args.get('proxy'))
        items = [{
            'id': v.get('id', ''),
            'title': v.get('title', ''),
            'duration': v.get('duration', 0),
            'view_count': v.get('view_count', 0),
        } for v in videos]
        respond({'success': True, 'total': len(items), 'videos': items})
    except Exception as e:
        import traceback
        error_response(str(e), traceback=traceback.format_exc())

def action_test_connection(args):
    """测试连接（验证依赖和代理）"""
    setup_proxy(args.get('proxy'))
    try:
        import yt_dlp
        from youtube_transcript_api import YouTubeTranscriptApi
        # 尝试获取一个公开视频的信息
        ydl_opts = {'quiet': True, 'no_warnings': True}
        if args.get('proxy'):
            ydl_opts['proxy'] = args.get('proxy')
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info("https://www.youtube.com/watch?v=dQw4w9WgXcQ", download=False)
        respond({
            'success': True,
            'yt_dlp_version': yt_dlp.version.__version__,
            'test_video_title': info.get('title', '')
        })
    except ImportError as e:
        error_response(f'缺少依赖：{e}。请运行：pip install yt-dlp youtube-transcript-api')
    except Exception as e:
        error_response(f'连接测试失败：{e}')


def _scan_missing_targets(scan_dir, min_size):
    """扫描目录，返回所有字幕缺失的笔记列表"""
    targets = []
    for fname in sorted(os.listdir(scan_dir)):
        if not fname.endswith('.md'):
            continue
        fpath = os.path.join(scan_dir, fname)
        try:
            with open(fpath, 'r', encoding='utf-8') as f:
                content = f.read()
        except Exception:
            continue

        m = re.search(r'watch\?v=([0-9A-Za-z_-]{11})', content)
        if not m:
            continue
        vid = m.group(1)

        is_missing = False
        if re.search(r'[（(]无字幕[）)]', content):
            is_missing = True
        elif not re.search(r'\[\d{2}:\d{2}\]', content):
            is_missing = True
        elif len(content) < min_size:
            is_missing = True

        if is_missing:
            targets.append({'file': fpath, 'fname': fname, 'video_id': vid})
    return targets


def _write_transcript_to_note(file_path, new_transcript_text):
    """把字幕写入笔记，处理三种文件结构（正常标题/乱码标题/无标题）"""
    with open(file_path, 'r', encoding='utf-8') as f:
        content = f.read()

    new_content = None
    # 方案 A：精确匹配 "## 字幕原文"
    patA = re.compile(r'(## 字幕原文[^\n]*\n+)(.*?)(?=\n---\s*\n|\Z)', re.DOTALL)
    mA = patA.search(content)
    if mA:
        new_content = content[:mA.start()] + mA.group(1) + new_transcript_text + '\n' + content[mA.end():]
    else:
        # 方案 B：替换文件中最后一个 "## ..." 区块（含乱码标题）
        all_h2 = list(re.finditer(r'\n(## [^\n]+)\n', content))
        if all_h2:
            last = all_h2[-1]
            after_header_start = last.end()
            rest = content[after_header_start:]
            end_marker = re.search(r'\n---\s*\n', rest)
            absolute_end = after_header_start + end_marker.start() if end_marker else len(content)
            new_content = (
                content[:last.start()] +
                '\n## 字幕原文（带时间戳）\n\n' +
                new_transcript_text + '\n' +
                content[absolute_end:]
            )

    if new_content is None:
        new_content = content.rstrip() + '\n\n## 字幕原文（带时间戳）\n\n' + new_transcript_text + '\n'

    with open(file_path, 'w', encoding='utf-8') as f:
        f.write(new_content)


def action_refetch_missing(args):
    """扫描已有笔记，对字幕缺失的笔记重新抓字幕并写回。
    支持多轮重试：第1轮失败的会在第2、3轮再次尝试。"""
    import time
    setup_proxy(args.get('proxy'))
    output_dir = args.get('output_dir', '')
    sub_dir = args.get('sub_dir', '')
    languages = args.get('languages', ['en'])
    proxy = args.get('proxy')
    min_size = args.get('min_transcript_size', 200)
    max_rounds = int(args.get('max_rounds', 3))  # 最多重试 3 轮

    if not output_dir:
        error_response('output_dir 是必填参数')
        return

    scan_dir = os.path.join(output_dir, sub_dir) if sub_dir else output_dir
    if not os.path.isdir(scan_dir):
        error_response(f'目录不存在：{scan_dir}')
        return

    targets = _scan_missing_targets(scan_dir, min_size)

    if not targets:
        respond({'success': True, 'total_scanned': 0, 'missing': 0, 'fixed': 0, 'failed': 0,
                 'rounds': 0, 'message': '没有发现缺失字幕的笔记'})
        return

    initial_count = len(targets)
    log_progress(f'发现 {initial_count} 个字幕缺失的笔记，开始补抓（最多 {max_rounds} 轮）...')

    total_fixed = 0
    last_failed_list = []
    round_summary = []

    for round_num in range(1, max_rounds + 1):
        if not targets:
            break

        log_progress(f'\n=== 第 {round_num} 轮：处理 {len(targets)} 个待补抓笔记 ===')
        round_fixed = 0
        round_failed = 0
        next_round_targets = []

        for i, t in enumerate(targets, 1):
            log_progress(f'[轮{round_num} {i}/{len(targets)}] {t["fname"][:60]}...')
            try:
                transcript = get_transcript(t['video_id'], languages, proxy)
            except Exception as e:
                transcript = None
                log_progress(f'  抓取异常: {e}')

            if not transcript:
                round_failed += 1
                next_round_targets.append(t)
                continue

            new_transcript_text = format_transcript(transcript)
            try:
                _write_transcript_to_note(t['file'], new_transcript_text)
                round_fixed += 1
                total_fixed += 1
            except Exception as e:
                round_failed += 1
                next_round_targets.append(t)
                log_progress(f'  写入失败: {e}')

        round_summary.append({
            'round': round_num,
            'attempted': len(targets),
            'fixed': round_fixed,
            'failed': round_failed,
        })
        log_progress(f'第 {round_num} 轮完成：✅ {round_fixed} / ❌ {round_failed}')

        last_failed_list = [t['fname'] for t in next_round_targets]
        targets = next_round_targets

        # 轮间等待：让 IP 限流自然冷却
        if targets and round_num < max_rounds:
            wait_sec = 30 * round_num  # 30s, 60s
            log_progress(f'轮间等待 {wait_sec}s 让限流冷却...')
            time.sleep(wait_sec)

    respond({
        'success': True,
        'total_scanned': initial_count,
        'missing': initial_count,
        'fixed': total_fixed,
        'failed': len(last_failed_list),
        'rounds_run': len(round_summary),
        'round_summary': round_summary,
        'failed_list': last_failed_list[:30],
    })



def action_batch_summarize(args):
    """扫描已有笔记，对未生成 AI 摘要的笔记批量补总结。

    判定标准：笔记中不含"## AI 摘要"标题 → 视为缺总结。
    使用 ai_provider 指定的方式生成（默认 claude_cli）。
    """
    import time
    output_dir = args.get('output_dir', '')
    sub_dir = args.get('sub_dir', '')
    provider = args.get('ai_provider', 'claude_cli')
    api_key = args.get('ai_api_key', '')
    languages = args.get('languages', ['en'])  # 仅用于失败时记录
    max_notes = int(args.get('max_notes', 0))  # 0 = 不限
    dry_run = bool(args.get('dry_run', False))

    if not output_dir:
        error_response('output_dir 是必填参数')
        return

    scan_dir = os.path.join(output_dir, sub_dir) if sub_dir else output_dir
    if not os.path.isdir(scan_dir):
        error_response(f'目录不存在：{scan_dir}')
        return

    # 扫描所有 .md 文件，找出无摘要 + 有字幕的
    targets = []
    for fname in sorted(os.listdir(scan_dir)):
        if not fname.endswith('.md'):
            continue
        fpath = os.path.join(scan_dir, fname)
        try:
            with open(fpath, 'r', encoding='utf-8') as f:
                content = f.read()
        except Exception:
            continue

        # 必须有字幕（带 [mm:ss] 时间戳行）才能总结
        if not re.search(r'\[\d{2}:\d{2}\]', content):
            continue

        # 已有"## AI 摘要"则跳过
        if re.search(r'^##\s+AI\s*摘要', content, re.MULTILINE):
            continue

        # 提取标题（取第一行 # 标题，或 frontmatter 后第一个 #）
        title_match = re.search(r'^#\s+(.+)$', content, re.MULTILINE)
        title = title_match.group(1).strip() if title_match else fname.replace('.md', '')

        # 提取字幕（[mm:ss] xxx 行的拼接）
        transcript_lines = re.findall(r'\[\d{2}:\d{2}\][^\n]*', content)
        transcript_text = '\n'.join(transcript_lines)

        if len(transcript_text) < 100:
            continue  # 字幕太短没意义

        targets.append({
            'file': fpath,
            'fname': fname,
            'title': title,
            'transcript': transcript_text,
        })

    if max_notes > 0:
        targets = targets[:max_notes]

    if not targets:
        respond({'success': True, 'total_scanned': 0, 'missing': 0, 'summarized': 0, 'failed': 0,
                 'message': '没有发现需要总结的笔记'})
        return

    if dry_run:
        respond({
            'success': True,
            'dry_run': True,
            'missing': len(targets),
            'sample': [t['fname'] for t in targets[:10]],
            'message': f'将处理 {len(targets)} 个笔记（dry_run，未实际调用 AI）',
        })
        return

    log_progress(f'发现 {len(targets)} 个无摘要笔记，开始批量总结（provider={provider}）...')

    summarized = 0
    failed = 0
    failed_list = []

    for i, t in enumerate(targets, 1):
        log_progress(f'[{i}/{len(targets)}] 总结 {t["fname"][:60]}...')
        try:
            ai_text = ai_summarize(t['transcript'], t['title'], provider, api_key)
        except Exception as e:
            ai_text = ''
            log_progress(f'  AI 调用异常: {e}')

        if not ai_text or '生成失败' in ai_text:
            failed += 1
            failed_list.append(t['fname'])
            continue

        # 写入笔记：把 AI 摘要插入到 "## 视频简介" 段之后、下一个 ## 之前
        try:
            with open(t['file'], 'r', encoding='utf-8') as f:
                content = f.read()

            # 策略：找 "## 视频简介" 段，在它的下一个 "## " 之前插入摘要
            # 兜底：找不到就在 frontmatter 之后插
            inserted = False

            m_intro = re.search(r'(##\s+视频简介\s*\n.*?)(\n##\s+)', content, re.DOTALL)
            if m_intro:
                # 在视频简介段后插入摘要
                new_content = content[:m_intro.end(1)] + '\n\n' + ai_text.strip() + '\n' + content[m_intro.end(1):]
                inserted = True
            else:
                # 兜底：在第一个 \n---\n 后或第一个 # 标题后插
                m_fm = re.search(r'\n---\s*\n', content)
                if m_fm:
                    pos = m_fm.end()
                    # 跳过紧接着的 # 标题行
                    rest = content[pos:]
                    m_h1 = re.search(r'^#\s+[^\n]+\n', rest, re.MULTILINE)
                    if m_h1:
                        pos += m_h1.end()
                    new_content = content[:pos] + '\n' + ai_text.strip() + '\n' + content[pos:]
                    inserted = True

            if not inserted:
                # 实在找不到位置，追加到文件开头
                new_content = ai_text.strip() + '\n\n' + content

            with open(t['file'], 'w', encoding='utf-8') as f:
                f.write(new_content)

            summarized += 1
        except Exception as e:
            failed += 1
            failed_list.append(f'{t["fname"]} (写入失败: {e})')

    respond({
        'success': True,
        'total_scanned': len(targets),
        'missing': len(targets),
        'summarized': summarized,
        'failed': failed,
        'failed_list': failed_list[:30],
    })


# ========== 主入口 ==========

def main():
    try:
        args_json = sys.stdin.read()
        args = json.loads(args_json)
    except Exception as e:
        error_response(f'参数解析失败：{e}')
        return

    action = args.get('action', '')
    handlers = {
        'fetch_video': action_fetch_video,
        'fetch_channel': action_fetch_channel,
        'list_channel': action_list_channel,
        'test_connection': action_test_connection,
        'refetch_missing': action_refetch_missing,
        'batch_summarize': action_batch_summarize,
    }

    handler = handlers.get(action)
    if not handler:
        error_response(f'未知操作：{action}')
        return

    handler(args)

if __name__ == '__main__':
    main()
