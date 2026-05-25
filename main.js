'use strict';

const obsidian = require('obsidian');
const { exec, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const DEFAULT_SETTINGS = {
    pythonPath: 'python',
    proxy: 'http://127.0.0.1:10809',
    outputDir: '03-Resoources(资源)/YouTube笔记',
    maxVideos: 5,
    languages: 'en,zh-Hans,zh-CN,zh',
    enableAiSummary: false,
    aiProvider: 'claude_cli',
    aiApiKey: '',
    channels: [],
    autoUpdate: false,
    updateIntervalHours: 24,
    noteTemplate: `---
tags: [YouTube, {{author}}, 视频笔记]
source: {{url}}
author: {{author}}
upload_date: {{upload_date}}
duration: {{duration}}
view_count: {{view_count}}
created: {{created}}
status: 待整理
---

# {{title}}

## 视频信息

- **作者**：{{author}}
- **链接**：{{url}}
- **发布日期**：{{upload_date}}
- **时长**：{{duration}}
- **播放量**：{{view_count}}

## 视频简介

{{description}}

{{ai_summary}}

---

## 字幕原文（带时间戳）

{{transcript}}

---

*抓取时间：{{fetched_at}}*
`
};

class YouTubeNotesFetcherPlugin extends obsidian.Plugin {

    async onload() {
        console.log('Loading YouTube Notes Fetcher plugin');
        await this.loadSettings();

        // 确保 Python 后端脚本存在
        await this.ensureBackendScript();

        // 命令：抓取单个视频
        this.addCommand({
            id: 'fetch-single-video',
            name: '抓取单个 YouTube 视频',
            callback: () => {
                new SingleVideoModal(this.app, this).open();
            }
        });

        // 命令：从订阅频道抓取
        this.addCommand({
            id: 'fetch-from-channels',
            name: '从订阅频道抓取最新视频',
            callback: async () => {
                await this.fetchFromAllChannels({ mode: 'latest' });
            }
        });

        // 命令：抓取频道全部历史视频
        this.addCommand({
            id: 'fetch-all-history',
            name: '抓取频道全部历史视频（耗时长）',
            callback: async () => {
                if (this.settings.channels.length === 0) {
                    new obsidian.Notice('请先添加订阅频道', 5000);
                    return;
                }
                new ChannelPickerModal(this.app, this, async (channel) => {
                    const ok = await this.confirmDialog(
                        `确认抓取 "${channel.name}" 全部历史视频？`,
                        '该操作可能耗时较长，且会调用大量YouTube请求。已存在的视频会自动跳过。'
                    );
                    if (!ok) return;
                    await this.fetchFromChannel(channel, {
                        mode: 'all',
                        maxVideos: 0,
                        incrementalOnly: true
                    });
                }).open();
            }
        });

        // 命令：增量检查所有频道（快速，遇见旧视频即停）
        this.addCommand({
            id: 'check-channel-updates',
            name: '增量检查订阅频道更新（快速）',
            callback: async () => {
                await this.fetchFromAllChannels({
                    mode: 'check',
                    maxVideos: 50,        // 单次最多扫50个，足够覆盖更新
                    incrementalOnly: true,
                    stopOnExisting: true  // 遇到已存在视频立即停
                });
            }
        });

        // 命令：管理订阅频道
        this.addCommand({
            id: 'manage-channels',
            name: '管理订阅频道',
            callback: () => {
                new ChannelManagerModal(this.app, this).open();
            }
        });

        // 命令：补抓缺失字幕
        this.addCommand({
            id: 'refetch-missing-transcripts',
            name: '补抓缺失字幕（用 yt-dlp，绕过 IP 限流）',
            callback: async () => {
                await this.refetchMissingTranscripts('');
            }
        });

        // 编辑器右键菜单：检测选中的YouTube链接
        this.registerEvent(
            this.app.workspace.on('editor-menu', (menu, editor) => {
                const selection = editor.getSelection().trim();
                if (this.isYouTubeUrl(selection)) {
                    menu.addItem((item) => {
                        item.setTitle('导入为 YouTube 笔记')
                            .setIcon('youtube')
                            .onClick(async () => {
                                await this.fetchSingleVideo(selection);
                            });
                    });
                }
            })
        );

        // 设置面板
        this.addSettingTab(new YouTubeNotesSettingTab(this.app, this));

        // Ribbon 图标（统一入口：单视频 / 检查更新 / 频道订阅 三合一）
        this.addRibbonIcon('youtube', 'YouTube Notes Fetcher', () => {
            new YouTubeToolboxModal(this.app, this).open();
        });

        // 启动定时更新
        this.startAutoUpdate();
    }

    onunload() {
        console.log('Unloading YouTube Notes Fetcher plugin');
        if (this.updateInterval) {
            clearInterval(this.updateInterval);
        }
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }

    isYouTubeUrl(text) {
        return /^https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(text);
    }

    getPluginDir() {
        return path.join(this.app.vault.adapter.basePath, '.obsidian', 'plugins', 'youtube-notes-fetcher');
    }

    getVaultPath() {
        return this.app.vault.adapter.basePath;
    }

    async ensureBackendScript() {
        const scriptPath = path.join(this.getPluginDir(), 'backend.py');
        if (!fs.existsSync(scriptPath)) {
            console.error('Backend script missing: ' + scriptPath);
        }
    }

    runBackend(args) {
        return new Promise((resolve, reject) => {
            const scriptPath = path.join(this.getPluginDir(), 'backend.py');
            const argsJson = JSON.stringify(args);

            // 使用 spawn 而非 exec，确保 UTF-8 编码（避免中文路径乱码）
            // 关键：env 中设置 PYTHONIOENCODING=utf-8 强制 Python 用 UTF-8 处理 stdin/stdout
            const child = spawn(this.settings.pythonPath, [scriptPath], {
                cwd: this.getVaultPath(),
                windowsHide: true,
                env: {
                    ...process.env,
                    PYTHONIOENCODING: 'utf-8',
                    PYTHONUTF8: '1'
                }
            });

            let stdout = '';
            let stderr = '';
            // 明确设置 UTF-8 编码读取
            child.stdout.setEncoding('utf-8');
            child.stderr.setEncoding('utf-8');
            child.stdout.on('data', (data) => { stdout += data; });
            child.stderr.on('data', (data) => { stderr += data; });

            child.on('error', (error) => {
                reject({ error: error.message, stderr });
            });

            child.on('close', (code) => {
                if (code !== 0) {
                    reject({ error: `Python exited with code ${code}`, stdout, stderr });
                    return;
                }
                try {
                    const result = JSON.parse(stdout);
                    resolve(result);
                } catch (e) {
                    reject({ error: 'Failed to parse output', stdout, stderr });
                }
            });

            // stdin 用 UTF-8 写入
            child.stdin.write(argsJson, 'utf-8');
            child.stdin.end();
        });
    }

    async fetchSingleVideo(url) {
        const notice = new obsidian.Notice('正在抓取视频，请稍候...', 0);
        try {
            const args = {
                action: 'fetch_video',
                url: url,
                output_dir: this.settings.outputDir,
                proxy: this.settings.proxy,
                languages: this.settings.languages.split(','),
                template: this.settings.noteTemplate,
                ai_summary: this.settings.enableAiSummary,
                ai_provider: this.settings.aiProvider,
                ai_api_key: this.settings.aiApiKey
            };
            const result = await this.runBackend(args);
            notice.hide();
            if (result.success) {
                new obsidian.Notice(`✅ 已保存：${result.title}`, 5000);
                if (result.file_path) {
                    const file = this.app.vault.getAbstractFileByPath(result.file_path);
                    if (file) {
                        await this.app.workspace.getLeaf().openFile(file);
                    }
                }
            } else {
                new obsidian.Notice(`❌ 抓取失败：${result.error}`, 8000);
            }
        } catch (e) {
            notice.hide();
            new obsidian.Notice(`❌ 错误：${e.error || e}`, 8000);
            console.error(e);
        }
    }

    async fetchFromChannel(channel, options = {}) {
        // options:
        //   maxVideos: 限制数量，0或null=全部
        //   incrementalOnly: true 跳过已存在
        //   stopOnExisting: true 遇已存在视频立即停止（最快增量）
        const mode = options.mode || 'latest'; // 'latest' | 'all' | 'incremental' | 'check'
        const maxVideos = options.maxVideos !== undefined
            ? options.maxVideos
            : this.settings.maxVideos;
        const incrementalOnly = options.incrementalOnly === true;
        const stopOnExisting = options.stopOnExisting === true;

        const modeLabel = {
            'latest': `最新${maxVideos}个`,
            'all': '全部历史',
            'incremental': '增量更新（全量扫描）',
            'check': '增量检查（快速）'
        }[mode] || '抓取';

        const notice = new obsidian.Notice(`📺 ${channel.name}（${modeLabel}）抓取中...`, 0);
        try {
            const args = {
                action: 'fetch_channel',
                channel_url: channel.url,
                channel_name: channel.name,
                max_videos: maxVideos,
                incremental_only: incrementalOnly,
                stop_on_existing: stopOnExisting,
                output_dir: this.settings.outputDir,
                proxy: this.settings.proxy,
                languages: this.settings.languages.split(','),
                template: this.settings.noteTemplate,
                ai_summary: this.settings.enableAiSummary,
                ai_provider: this.settings.aiProvider,
                ai_api_key: this.settings.aiApiKey
            };
            const result = await this.runBackend(args);
            notice.hide();
            if (result.success) {
                const stopHint = result.stopped_early ? '（遇到已抓取视频，已停止）' : '';
                new obsidian.Notice(
                    `✅ ${channel.name}：新增 ${result.saved} | 跳过 ${result.skipped} | 失败 ${result.failed}${stopHint}`,
                    8000
                );
            } else {
                new obsidian.Notice(`❌ 频道抓取失败：${result.error}`, 8000);
            }
            return result;
        } catch (e) {
            notice.hide();
            new obsidian.Notice(`❌ 错误：${e.error || e}`, 8000);
            console.error(e);
            return { success: false };
        }
    }

    async refetchMissingTranscripts(subDir = '') {
        // 扫描已有笔记，对字幕缺失的视频重新抓取字幕并写回原文件
        const dirLabel = subDir ? `子目录 ${subDir}` : '全部输出目录';
        const notice = new obsidian.Notice(`🔧 正在扫描${dirLabel}，请稍候...`, 0);
        try {
            const args = {
                action: 'refetch_missing',
                output_dir: this.settings.outputDir,
                sub_dir: subDir,
                proxy: this.settings.proxy,
                languages: this.settings.languages.split(','),
                min_transcript_size: 200
            };
            const result = await this.runBackend(args);
            notice.hide();
            if (result.success) {
                if (result.missing === 0) {
                    new obsidian.Notice('✅ 所有笔记字幕完整，无需补抓', 5000);
                } else {
                    const msg = `补抓完成：✅ 成功 ${result.fixed} / ❌ 失败 ${result.failed}（共扫描 ${result.missing} 个缺失）`;
                    new obsidian.Notice(msg, 8000);
                    console.log('[YouTube Notes] 补抓详情', result);
                    if (result.failed > 0 && result.failed_list) {
                        console.warn('[YouTube Notes] 失败列表（前20个）：', result.failed_list);
                    }
                }
            } else {
                new obsidian.Notice(`❌ 补抓失败：${result.error}`, 8000);
            }
        } catch (e) {
            notice.hide();
            new obsidian.Notice(`❌ 错误：${e.error || e}`, 8000);
            console.error(e);
        }
    }

    async fetchFromAllChannels(options = {}) {
        if (this.settings.channels.length === 0) {
            new obsidian.Notice('未配置任何订阅频道，请先在设置中添加', 5000);
            return;
        }
        let totalSaved = 0, totalSkipped = 0, totalFailed = 0;
        for (const channel of this.settings.channels) {
            const r = await this.fetchFromChannel(channel, options);
            if (r && r.success) {
                totalSaved += r.saved || 0;
                totalSkipped += r.skipped || 0;
                totalFailed += r.failed || 0;
            }
        }
        new obsidian.Notice(
            `🎉 全部完成 | 新增 ${totalSaved} | 跳过 ${totalSkipped} | 失败 ${totalFailed}`,
            10000
        );
    }

    startAutoUpdate() {
        if (this.updateInterval) clearInterval(this.updateInterval);
        if (!this.settings.autoUpdate) return;
        const intervalMs = this.settings.updateIntervalHours * 3600 * 1000;
        this.updateInterval = setInterval(() => {
            // 定时更新使用最快的增量检查模式
            this.fetchFromAllChannels({
                mode: 'check',
                maxVideos: 50,
                incrementalOnly: true,
                stopOnExisting: true
            });
        }, intervalMs);
        console.log(`YouTube Notes Fetcher: 自动更新已启动，每 ${this.settings.updateIntervalHours} 小时检查一次`);
    }

    async confirmDialog(title, message) {
        return new Promise((resolve) => {
            const modal = new obsidian.Modal(this.app);
            modal.titleEl.setText(title);
            const content = modal.contentEl;
            content.createEl('p', { text: message });
            const btnBox = content.createDiv();
            btnBox.style.display = 'flex';
            btnBox.style.gap = '10px';
            btnBox.style.justifyContent = 'flex-end';
            btnBox.style.marginTop = '15px';
            const cancel = btnBox.createEl('button', { text: '取消' });
            cancel.onclick = () => { modal.close(); resolve(false); };
            const ok = btnBox.createEl('button', { text: '确认' });
            ok.classList.add('mod-cta');
            ok.onclick = () => { modal.close(); resolve(true); };
            modal.open();
        });
    }
}

// ============== 频道选择器 ==============
class ChannelPickerModal extends obsidian.Modal {
    constructor(app, plugin, onPick) {
        super(app);
        this.plugin = plugin;
        this.onPick = onPick;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h2', { text: '选择频道' });

        const channels = this.plugin.settings.channels;
        if (!channels || channels.length === 0) {
            contentEl.createEl('p', { text: '暂无订阅频道，请先添加' });
            return;
        }

        channels.forEach((channel) => {
            const btn = contentEl.createEl('button', {
                text: `📺 ${channel.name}`
            });
            btn.style.display = 'block';
            btn.style.width = '100%';
            btn.style.marginBottom = '6px';
            btn.style.padding = '10px';
            btn.style.textAlign = 'left';
            btn.onclick = () => {
                this.close();
                this.onPick(channel);
            };
        });
    }

    onClose() {
        this.contentEl.empty();
    }
}

// ============== 工具箱弹窗（统一入口：单视频 / 检查更新 / 订阅管理） ==============
class YouTubeToolboxModal extends obsidian.Modal {
    constructor(app, plugin) {
        super(app);
        this.plugin = plugin;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h2', { text: 'YouTube Notes Fetcher' });

        // —— 区域 1：单视频抓取 ——
        const section1 = contentEl.createDiv();
        section1.createEl('h3', { text: '🎬 抓取单个视频' });

        const inputEl = section1.createEl('input', {
            type: 'text',
            placeholder: '粘贴 YouTube 视频链接...'
        });
        inputEl.style.width = '100%';
        inputEl.style.marginBottom = '8px';
        inputEl.style.padding = '8px';

        const fetchBtn = section1.createEl('button', { text: '开始抓取', cls: 'mod-cta' });
        fetchBtn.style.width = '100%';
        fetchBtn.onclick = async () => {
            const url = inputEl.value.trim();
            if (!url) {
                new obsidian.Notice('请输入视频链接');
                return;
            }
            this.close();
            await this.plugin.fetchSingleVideo(url);
        };
        inputEl.onkeydown = (e) => {
            if (e.key === 'Enter') fetchBtn.click();
        };

        contentEl.createEl('hr', { attr: { style: 'margin: 18px 0; opacity: 0.3;' } });

        // —— 区域 2：检查订阅频道更新 ——
        const section2 = contentEl.createDiv();
        section2.createEl('h3', { text: '🔄 检查订阅频道更新' });
        const subCount = (this.plugin.settings.channels || []).length;
        section2.createEl('p', {
            text: subCount > 0
                ? `当前已订阅 ${subCount} 个频道，遇到已存在视频自动停止（5-10 秒完成）。`
                : '尚未订阅任何频道，请先在下方"管理订阅频道"中添加。',
            attr: { style: 'color: var(--text-muted); font-size: 13px; margin: 4px 0 8px 0;' }
        });

        const checkBtn = section2.createEl('button', { text: '🔍 立即检查更新' });
        checkBtn.style.width = '100%';
        checkBtn.disabled = subCount === 0;
        checkBtn.onclick = async () => {
            this.close();
            await this.plugin.fetchFromAllChannels({
                mode: 'check',
                maxVideos: 50,
                incrementalOnly: true,
                stopOnExisting: true
            });
        };

        contentEl.createEl('hr', { attr: { style: 'margin: 18px 0; opacity: 0.3;' } });

        // —— 区域 3：管理频道订阅 ——
        const section3 = contentEl.createDiv();
        section3.createEl('h3', { text: '📡 管理订阅频道' });
        section3.createEl('p', {
            text: '添加 / 删除频道，或对单个频道进行抓取（最新 N 个 / 全部历史）。',
            attr: { style: 'color: var(--text-muted); font-size: 13px; margin: 4px 0 8px 0;' }
        });

        const manageBtn = section3.createEl('button', { text: '⚙️ 打开订阅管理面板' });
        manageBtn.style.width = '100%';
        manageBtn.onclick = () => {
            this.close();
            new ChannelManagerModal(this.app, this.plugin, { returnTo: 'toolbox' }).open();
        };

        contentEl.createEl('hr', { attr: { style: 'margin: 18px 0; opacity: 0.3;' } });

        // —— 区域 4：补抓缺失字幕 ——
        const section4 = contentEl.createDiv();
        section4.createEl('h3', { text: '🔧 补抓缺失字幕' });
        section4.createEl('p', {
            text: '扫描已有笔记，对字幕缺失（被 IP 限流的）的视频用 yt-dlp 重新抓取。可指定子目录（如 DanKoe）只扫单个频道。',
            attr: { style: 'color: var(--text-muted); font-size: 13px; margin: 4px 0 8px 0;' }
        });

        const subDirInput = section4.createEl('input', {
            type: 'text',
            placeholder: '子目录（留空 = 扫全部输出目录），如：DanKoe'
        });
        subDirInput.style.width = '100%';
        subDirInput.style.marginBottom = '8px';
        subDirInput.style.padding = '6px';

        const refetchBtn = section4.createEl('button', { text: '🔧 开始补抓' });
        refetchBtn.style.width = '100%';
        refetchBtn.onclick = async () => {
            const subDir = subDirInput.value.trim();
            this.close();
            await this.plugin.refetchMissingTranscripts(subDir);
        };

        contentEl.createEl('hr', { attr: { style: 'margin: 18px 0; opacity: 0.3;' } });
        const closeBtn = contentEl.createEl('button', { text: '关闭' });
        closeBtn.style.width = '100%';
        closeBtn.onclick = () => this.close();

        setTimeout(() => inputEl.focus(), 50);
    }

    onClose() {
        this.contentEl.empty();
    }
}

// ============== 单视频抓取弹窗 ==============
class SingleVideoModal extends obsidian.Modal {
    constructor(app, plugin) {
        super(app);
        this.plugin = plugin;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h2', { text: '抓取 YouTube 视频' });

        const inputEl = contentEl.createEl('input', {
            type: 'text',
            placeholder: '粘贴 YouTube 视频链接...'
        });
        inputEl.style.width = '100%';
        inputEl.style.marginBottom = '10px';
        inputEl.style.padding = '8px';

        const btnContainer = contentEl.createDiv();
        btnContainer.style.display = 'flex';
        btnContainer.style.gap = '10px';

        const fetchBtn = btnContainer.createEl('button', { text: '开始抓取' });
        fetchBtn.classList.add('mod-cta');
        fetchBtn.onclick = async () => {
            const url = inputEl.value.trim();
            if (!url) {
                new obsidian.Notice('请输入视频链接');
                return;
            }
            this.close();
            await this.plugin.fetchSingleVideo(url);
        };

        const cancelBtn = btnContainer.createEl('button', { text: '取消' });
        cancelBtn.onclick = () => this.close();

        inputEl.focus();
        inputEl.onkeydown = (e) => {
            if (e.key === 'Enter') fetchBtn.click();
        };
    }

    onClose() {
        this.contentEl.empty();
    }
}

// ============== 频道管理弹窗 ==============
class ChannelManagerModal extends obsidian.Modal {
    constructor(app, plugin, options = {}) {
        super(app);
        this.plugin = plugin;
        // 从工具箱打开时传 'toolbox'，关闭后会返回工具箱
        this.returnTo = options.returnTo || null;
    }

    onClose() {
        this.contentEl.empty();
        // 如果是从工具箱打开的，关闭后返回工具箱
        if (this.returnTo === 'toolbox') {
            // 用 setTimeout 确保当前 modal 完全关闭后再打开新的
            setTimeout(() => {
                new YouTubeToolboxModal(this.app, this.plugin).open();
            }, 50);
        }
    }

    onOpen() {
        this.render();
    }

    render() {
        const { contentEl } = this;
        contentEl.empty();

        // 顶部返回按钮（仅当从工具箱打开时显示）
        if (this.returnTo === 'toolbox') {
            const backBtn = contentEl.createEl('button', { text: '← 返回主面板' });
            backBtn.style.marginBottom = '10px';
            backBtn.style.background = 'transparent';
            backBtn.style.border = 'none';
            backBtn.style.cursor = 'pointer';
            backBtn.style.color = 'var(--text-accent)';
            backBtn.style.padding = '4px 0';
            backBtn.onclick = () => this.close(); // close 后 onClose 自动返回
        }

        contentEl.createEl('h2', { text: '订阅频道管理' });

        // 添加新频道
        const addContainer = contentEl.createDiv();
        addContainer.style.marginBottom = '20px';
        addContainer.style.padding = '10px';
        addContainer.style.border = '1px solid var(--background-modifier-border)';
        addContainer.style.borderRadius = '6px';

        addContainer.createEl('h3', { text: '添加新频道' });

        const nameInput = addContainer.createEl('input', {
            type: 'text',
            placeholder: '频道名称（如：DanKoe）'
        });
        nameInput.style.width = '100%';
        nameInput.style.marginBottom = '8px';
        nameInput.style.padding = '6px';

        const urlInput = addContainer.createEl('input', {
            type: 'text',
            placeholder: '频道URL（如：https://www.youtube.com/@SomeChannel/videos）'
        });
        urlInput.style.width = '100%';
        urlInput.style.marginBottom = '8px';
        urlInput.style.padding = '6px';

        const addBtn = addContainer.createEl('button', { text: '+ 添加频道' });
        addBtn.classList.add('mod-cta');
        addBtn.onclick = async () => {
            const name = nameInput.value.trim();
            const url = urlInput.value.trim();
            if (!name || !url) {
                new obsidian.Notice('请输入完整信息');
                return;
            }
            this.plugin.settings.channels.push({ name, url });
            await this.plugin.saveSettings();
            this.render();
        };

        // 已有频道列表
        contentEl.createEl('h3', { text: '已订阅频道' });
        const listEl = contentEl.createDiv();

        if (this.plugin.settings.channels.length === 0) {
            listEl.createEl('p', { text: '暂无订阅频道', cls: 'setting-item-description' });
        } else {
            this.plugin.settings.channels.forEach((channel, index) => {
                const itemEl = listEl.createDiv();
                itemEl.style.padding = '10px';
                itemEl.style.border = '1px solid var(--background-modifier-border)';
                itemEl.style.borderRadius = '6px';
                itemEl.style.marginBottom = '8px';
                itemEl.style.display = 'flex';
                itemEl.style.justifyContent = 'space-between';
                itemEl.style.alignItems = 'center';

                const info = itemEl.createDiv();
                info.createEl('strong', { text: channel.name });
                info.createEl('br');
                const urlEl = info.createEl('small', { text: channel.url });
                urlEl.style.color = 'var(--text-muted)';

                const btnGroup = itemEl.createDiv();
                btnGroup.style.display = 'flex';
                btnGroup.style.gap = '6px';
                btnGroup.style.flexWrap = 'wrap';

                const fetchBtn = btnGroup.createEl('button', { text: '最新N个' });
                fetchBtn.title = `抓取最新 ${this.plugin.settings.maxVideos} 个`;
                fetchBtn.onclick = async () => {
                    this.close();
                    await this.plugin.fetchFromChannel(channel, { mode: 'latest' });
                };

                const checkBtn = btnGroup.createEl('button', { text: '🔄 检查更新' });
                checkBtn.title = '快速检查新视频（遇到旧视频即停）';
                checkBtn.onclick = async () => {
                    this.close();
                    await this.plugin.fetchFromChannel(channel, {
                        mode: 'check',
                        maxVideos: 50,
                        incrementalOnly: true,
                        stopOnExisting: true
                    });
                };

                const allBtn = btnGroup.createEl('button', { text: '📚 全部历史' });
                allBtn.title = '抓取该频道所有历史视频（已存在的会跳过）';
                allBtn.onclick = async () => {
                    const ok = await this.plugin.confirmDialog(
                        `抓取 "${channel.name}" 全部历史？`,
                        '该操作可能耗时较长。已存在的视频会自动跳过。'
                    );
                    if (!ok) return;
                    this.close();
                    await this.plugin.fetchFromChannel(channel, {
                        mode: 'all',
                        maxVideos: 0,
                        incrementalOnly: true
                    });
                };

                const removeBtn = btnGroup.createEl('button', { text: '🗑️' });
                removeBtn.title = '删除频道';
                removeBtn.classList.add('mod-warning');
                removeBtn.onclick = async () => {
                    const ok = await this.plugin.confirmDialog(
                        `删除频道 "${channel.name}"？`,
                        '已抓取的笔记不会被删除，仅从订阅列表移除。'
                    );
                    if (!ok) return;
                    this.plugin.settings.channels.splice(index, 1);
                    await this.plugin.saveSettings();
                    this.render();
                };
            });
        }

        // 全部频道操作按钮组
        const allBtnGroup = contentEl.createDiv();
        allBtnGroup.style.marginTop = '15px';
        allBtnGroup.style.display = 'flex';
        allBtnGroup.style.gap = '8px';
        allBtnGroup.style.flexWrap = 'wrap';

        const fetchAllBtn = allBtnGroup.createEl('button', { text: '🚀 抓取所有（最新N个）' });
        fetchAllBtn.classList.add('mod-cta');
        fetchAllBtn.style.flex = '1';
        fetchAllBtn.onclick = async () => {
            this.close();
            await this.plugin.fetchFromAllChannels({ mode: 'latest' });
        };

        const checkAllBtn = allBtnGroup.createEl('button', { text: '🔄 检查所有更新' });
        checkAllBtn.title = '快速增量检查（遇到旧视频即停）';
        checkAllBtn.style.flex = '1';
        checkAllBtn.onclick = async () => {
            this.close();
            await this.plugin.fetchFromAllChannels({
                mode: 'check',
                maxVideos: 50,
                incrementalOnly: true,
                stopOnExisting: true
            });
        };
    }
}

// ============== 设置面板 ==============
class YouTubeNotesSettingTab extends obsidian.PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display() {
        const { containerEl } = this;
        containerEl.empty();

        containerEl.createEl('h2', { text: 'YouTube Notes Fetcher 设置' });

        // ===== Python 配置 =====
        containerEl.createEl('h3', { text: '🐍 Python 配置' });

        new obsidian.Setting(containerEl)
            .setName('Python 路径')
            .setDesc('Python 可执行文件路径，默认 python，可填绝对路径如 C:\\Python313\\python.exe')
            .addText(text => text
                .setValue(this.plugin.settings.pythonPath)
                .onChange(async (value) => {
                    this.plugin.settings.pythonPath = value || 'python';
                    await this.plugin.saveSettings();
                }));

        new obsidian.Setting(containerEl)
            .setName('代理地址')
            .setDesc('HTTP 代理地址，留空表示不使用代理。常见端口：7890(Clash) / 10809(V2Ray) / 1080(SS)')
            .addText(text => text
                .setPlaceholder('http://127.0.0.1:10809')
                .setValue(this.plugin.settings.proxy)
                .onChange(async (value) => {
                    this.plugin.settings.proxy = value;
                    await this.plugin.saveSettings();
                }));

        // ===== 输出配置 =====
        containerEl.createEl('h3', { text: '📁 输出配置' });

        new obsidian.Setting(containerEl)
            .setName('输出目录')
            .setDesc('视频笔记保存的根目录（相对于库根）。每个频道会在此目录下建立子文件夹')
            .addText(text => text
                .setValue(this.plugin.settings.outputDir)
                .onChange(async (value) => {
                    this.plugin.settings.outputDir = value;
                    await this.plugin.saveSettings();
                }));

        new obsidian.Setting(containerEl)
            .setName('每次抓取视频数')
            .setDesc('从频道抓取最新N个视频（已存在的会自动跳过）')
            .addText(text => text
                .setValue(String(this.plugin.settings.maxVideos))
                .onChange(async (value) => {
                    this.plugin.settings.maxVideos = parseInt(value) || 5;
                    await this.plugin.saveSettings();
                }));

        new obsidian.Setting(containerEl)
            .setName('字幕语言优先级')
            .setDesc('用逗号分隔的语言代码，按优先级排序')
            .addText(text => text
                .setValue(this.plugin.settings.languages)
                .onChange(async (value) => {
                    this.plugin.settings.languages = value;
                    await this.plugin.saveSettings();
                }));

        // ===== AI 总结 =====
        containerEl.createEl('h3', { text: '🤖 AI 自动总结' });

        new obsidian.Setting(containerEl)
            .setName('启用 AI 总结')
            .setDesc('抓取后自动调用 AI 生成结构化笔记')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.enableAiSummary)
                .onChange(async (value) => {
                    this.plugin.settings.enableAiSummary = value;
                    await this.plugin.saveSettings();
                }));

        new obsidian.Setting(containerEl)
            .setName('AI 提供商')
            .setDesc('Claude Code CLI 无需 API key，使用本机已登录的 Claude 账号（推荐）')
            .addDropdown(dropdown => dropdown
                .addOption('claude_cli', 'Claude Code CLI（推荐，免 key）')
                .addOption('claude', 'Claude API (Anthropic)')
                .addOption('openai', 'OpenAI API (GPT)')
                .setValue(this.plugin.settings.aiProvider)
                .onChange(async (value) => {
                    this.plugin.settings.aiProvider = value;
                    await this.plugin.saveSettings();
                }));

        new obsidian.Setting(containerEl)
            .setName('API Key')
            .setDesc('对应提供商的 API Key（仅本地存储）')
            .addText(text => {
                text.inputEl.type = 'password';
                text.setValue(this.plugin.settings.aiApiKey)
                    .onChange(async (value) => {
                        this.plugin.settings.aiApiKey = value;
                        await this.plugin.saveSettings();
                    });
            });

        // ===== 定时更新 =====
        containerEl.createEl('h3', { text: '⏰ 定时更新' });

        new obsidian.Setting(containerEl)
            .setName('启用自动更新')
            .setDesc('定时自动检查订阅频道的新视频')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.autoUpdate)
                .onChange(async (value) => {
                    this.plugin.settings.autoUpdate = value;
                    await this.plugin.saveSettings();
                    this.plugin.startAutoUpdate();
                }));

        new obsidian.Setting(containerEl)
            .setName('更新间隔（小时）')
            .setDesc('每隔多少小时检查一次')
            .addText(text => text
                .setValue(String(this.plugin.settings.updateIntervalHours))
                .onChange(async (value) => {
                    this.plugin.settings.updateIntervalHours = parseInt(value) || 24;
                    await this.plugin.saveSettings();
                    this.plugin.startAutoUpdate();
                }));

        // ===== 笔记模板 =====
        containerEl.createEl('h3', { text: '📝 笔记模板' });
        containerEl.createEl('p', {
            text: '可用变量：{{title}} {{url}} {{author}} {{upload_date}} {{duration}} {{view_count}} {{description}} {{transcript}} {{ai_summary}} {{created}} {{fetched_at}}',
            cls: 'setting-item-description'
        });

        new obsidian.Setting(containerEl)
            .setName('笔记模板')
            .addTextArea(text => {
                text.inputEl.rows = 15;
                text.inputEl.style.width = '100%';
                text.inputEl.style.fontFamily = 'monospace';
                text.setValue(this.plugin.settings.noteTemplate)
                    .onChange(async (value) => {
                        this.plugin.settings.noteTemplate = value;
                        await this.plugin.saveSettings();
                    });
            });

        // ===== 频道管理快捷按钮 =====
        containerEl.createEl('h3', { text: '📺 订阅频道' });
        new obsidian.Setting(containerEl)
            .setName('管理订阅频道')
            .addButton(btn => btn
                .setButtonText('打开频道管理')
                .setCta()
                .onClick(() => {
                    new ChannelManagerModal(this.app, this.plugin).open();
                }));
    }
}

module.exports = YouTubeNotesFetcherPlugin;
