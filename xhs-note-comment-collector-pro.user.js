// ==UserScript==
// @name         小红书笔记正文与评论采集助手Pro
// @namespace    http://tampermonkey.net/
// @version      2.0.0
// @description  自动滚动采集 + 防风控随机延迟多级展开 + 完整帖子正文/标签/互动数据抓取；支持一键导出干净 Markdown (.md) / JSON (.json) / TSV (.tsv) 及复制到剪贴板，支持 SPA 切帖自动重置、可拖拽 Shadow DOM 面板、点赞过滤、快捷键与 DOM 选择器自检。
// @author       CallMe
// @match        *://*.xiaohongshu.com/explore*
// @match        *://*.xiaohongshu.com/search_result*
// @match        *://*.xiaohongshu.com/user/profile/*
// @match        *://*.xiaohongshu.com/discovery/item/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_setClipboard
// @grant        GM_notification
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    // 防止重复挂载
    if (window.__XHS_COLLECTOR_PRO_MOUNTED__) return;
    window.__XHS_COLLECTOR_PRO_MOUNTED__ = true;

    // ============================================================
    // 0. GM API 安全封装（兼容油猴沙盒与浏览器测试环境）
    // ============================================================
    const GMBridge = {
        getValue(key, defVal) {
            try {
                if (typeof GM_getValue === 'function') return GM_getValue(key, defVal);
                const raw = localStorage.getItem('xhs_cpro_' + key);
                return raw !== null ? JSON.parse(raw) : defVal;
            } catch {
                return defVal;
            }
        },
        setValue(key, val) {
            try {
                if (typeof GM_setValue === 'function') {
                    GM_setValue(key, val);
                } else {
                    localStorage.setItem('xhs_cpro_' + key, JSON.stringify(val));
                }
            } catch { /* ignore */ }
        },
        async copyText(text) {
            if (typeof GM_setClipboard === 'function') {
                GM_setClipboard(text, 'text');
                return true;
            }
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);
                return true;
            }
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            return true;
        },
        notify(title, text) {
            try {
                if (typeof GM_notification === 'function') {
                    GM_notification({ title, text, timeout: 2500 });
                }
            } catch { /* ignore */ }
        }
    };

    // ============================================================
    // 1. 持久化配置中心
    // ============================================================
    const DEFAULTS = {
        autoScroll: true,           // 自动向下滚动加载全部一级评论
        autoExpand: true,           // 自动点击展开楼中楼（含多页“展开更多回复”）
        maxExpand: 80,              // 单帖最大展开点击次数（防风控）
        maxRounds: 300,             // 最大滚动轮次（防死循环）
        scrollStep: 680,            // 每轮向下滚动像素
        idleRounds: 6,              // 到底且连续无新增多少轮判定结束
        delayMin: 800,              // 防风控随机最小延迟 (ms)
        delayMax: 2200,             // 防风控随机最大延迟 (ms)
        minLikes: 0,                // 导出最低点赞数（0 表示全部导出）
        alwaysKeepAuthor: true,     // 开启点赞过滤时，是否始终保留帖主回复
        includePostBody: true,      // 导出时包含完整帖子正文、标签与互动数据
        shortcutsEnabled: true,     // 键盘快捷键开关
        collapsed: false,           // 面板默认展开状态
        panelPos: { x: null, y: null } // 拖拽位置记忆
    };

    const Config = {
        _cache: {},
        init() {
            Object.entries(DEFAULTS).forEach(([prop, defVal]) => {
                const storageKey = 'cfg_' + prop;
                Object.defineProperty(this, prop, {
                    get() {
                        if (!(storageKey in this._cache)) {
                            this._cache[storageKey] = GMBridge.getValue(storageKey, defVal);
                        }
                        return this._cache[storageKey];
                    },
                    set(v) {
                        this._cache[storageKey] = v;
                        GMBridge.setValue(storageKey, v);
                    },
                    enumerable: true
                });
            });
        }
    };
    Config.init();

    // ============================================================
    // 2. 真实运行时 DOM 选择器（核对自小红书网页端）
    //    限定在当前激活的 #noteContainer 内查询，避免 SPA 弹窗下抓取背景信息流节点
    // ============================================================
    const SEL = {
        noteRoot: ['#noteContainer', '.note-detail-mask .note-container', '.note-container'],
        scroller: ['.note-scroller', '#noteContainer', '.interaction-container'],
        postTitle: ['#detail-title', '.note-content .title'],
        postDesc: ['#detail-desc', '.note-content .desc'],
        postDescText: ['#detail-desc .note-text', '.note-content .desc .note-text'],
        postTags: ['#detail-desc a.tag', '#detail-desc a#hash-tag', '.note-content .desc a.tag'],
        postAuthor: [
            '.interaction-container .author-container .username',
            '.author-container .author-wrapper .username',
            ':scope > .author .username',
            '.author-wrapper .info .name .username',
            '.author-wrapper .info .name'
        ],
        postDate: ['.bottom-container .date', '.note-content .date'],
        postLikes: ['.engage-bar-container .like-wrapper .count', '.interact-container .like-wrapper .count'],
        postCollects: ['.engage-bar-container .collect-wrapper .count', '.interact-container .collect-wrapper .count'],
        postChats: ['.engage-bar-container .chat-wrapper .count', '.interact-container .chat-wrapper .count'],
        commentsContainer: ['.comments-container', '.comments-el .comments-container'],
        commentsTotal: ['.comments-container .total'],
        endMarker: ['.comments-container .end-container', '.end-container'],
        parentComment: ['.comments-container .parent-comment', '.parent-comment'],
        commentItem: '.comment-item',
        replyBox: '.reply-container',
        showMore: ['.reply-container .show-more', '.comments-container .show-more', '.show-more'],
        cAuthor: ['.author-wrapper .author .name', '.author .name', '.author-wrapper .name'],
        cAuthorTag: ['.tag.xhs-tag-author', '.author-wrapper .tag', '.author .tag'],
        cContent: ['.content .note-text', '.content'],
        cLike: ['.interactions .like .count', '.like-wrapper .count', '.like .count'],
        cReply: ['.interactions .reply .count', '.reply .count'],
        cDateBox: ['.info .date', '.date'],
        cLocation: ['.info .date .location', '.location'],
        cTopLabel: ['.labels .top', '.top-label'],
        cPicture: '.comment-picture img'
    };

    const DOM = {
        getNoteRoot() {
            for (const s of SEL.noteRoot) {
                const el = document.querySelector(s);
                if (el && el.offsetParent !== null) return el;
            }
            for (const s of SEL.noteRoot) {
                const el = document.querySelector(s);
                if (el) return el;
            }
            return null;
        },
        q(list, ctx = document) {
            if (!ctx) return null;
            const arr = Array.isArray(list) ? list : [list];
            for (const s of arr) {
                try {
                    const el = ctx.querySelector(s);
                    if (el) return el;
                } catch { /* ignore invalid :scope fallback */ }
            }
            return null;
        },
        qAll(list, ctx = document) {
            if (!ctx) return [];
            const arr = Array.isArray(list) ? list : [list];
            for (const s of arr) {
                try {
                    const els = ctx.querySelectorAll(s);
                    if (els.length) return Array.from(els);
                } catch { /* ignore */ }
            }
            return [];
        },
        isVisible(el) {
            if (!el) return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
        }
    };

    // ============================================================
    // 3. 通用解析工具
    // ============================================================
    function parseCount(raw) {
        const t = (raw || '').replace(/,/g, '').trim();
        if (!t) return 0;
        if (/万|w/i.test(t)) {
            const num = parseFloat(t);
            return Number.isFinite(num) ? Math.round(num * 10000) : 0;
        }
        const m = t.match(/\d+/);
        return m ? Number(m[0]) : 0;
    }

    function hashId(str) {
        let h = 0;
        for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
        return 'h' + (h >>> 0).toString(36);
    }

    function extractNoteId(url = location.href) {
        const m = url.match(/\/(?:explore|discovery\/item)\/([a-f0-9]{16,32})/i);
        return m ? m[1] : '';
    }

    /** 提取含表情 alt 的干净文本，保留换行并去除多余空格 */
    function extractRichText(el, excludeSelectors = []) {
        if (!el) return '';
        const clone = el.cloneNode(true);
        excludeSelectors.forEach((sel) => {
            clone.querySelectorAll(sel).forEach((node) => node.remove());
        });
        clone.querySelectorAll('img').forEach((img) => {
            const alt = (img.getAttribute('alt') || '').trim();
            img.replaceWith(document.createTextNode(alt));
        });
        clone.querySelectorAll('br').forEach((br) => br.replaceWith(document.createTextNode('\n')));
        return (clone.textContent || '')
            .replace(/\r\n/g, '\n')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    // ============================================================
    // 4. 帖子正文 & 评论数据提取层 + 增量去重仓库
    // ============================================================
    const Parser = {
        extractPostMeta() {
            const root = DOM.getNoteRoot() || document;
            const titleEl = DOM.q(SEL.postTitle, root);
            const descTextEl = DOM.q(SEL.postDescText, root) || DOM.q(SEL.postDesc, root);
            const tagEls = DOM.qAll(SEL.postTags, root);

            // 优先取可见作者元素（兼容桌面侧栏与窄屏顶栏）
            let author = '';
            for (const s of SEL.postAuthor) {
                try {
                    const cands = Array.from(root.querySelectorAll(s));
                    const vis = cands.find((el) => DOM.isVisible(el) && el.textContent.trim());
                    if (vis) { author = vis.textContent.trim(); break; }
                    if (!author && cands[0] && cands[0].textContent.trim()) {
                        author = cands[0].textContent.trim();
                    }
                } catch { /* ignore */ }
            }

            const tags = [...new Set(
                tagEls
                    .map((a) => (a.textContent || '').trim().replace(/^#*/, '#'))
                    .filter((t) => t.length > 1)
            )];

            const rawDesc = extractRichText(descTextEl);
            const cleanBody = extractRichText(descTextEl, ['a.tag', 'a#hash-tag']);
            const body = cleanBody || rawDesc;

            const dateEl = DOM.q(SEL.postDate, root);
            const likesEl = DOM.q(SEL.postLikes, root);
            const collectsEl = DOM.q(SEL.postCollects, root);
            const chatsEl = DOM.q(SEL.postChats, root);
            const totalEl = DOM.q(SEL.commentsTotal, root);

            const totalFromHeader = parseCount(totalEl?.textContent || '');
            const totalFromBar = parseCount(chatsEl?.textContent || '');

            return {
                noteId: extractNoteId(location.href),
                url: location.href,
                title: (titleEl?.textContent || '').trim() || (body ? body.slice(0, 28).replace(/\n/g, ' ') : '未命名小红书笔记'),
                author: author || '未知作者',
                body,
                rawDesc,
                tags,
                publishTime: (dateEl?.textContent || '').trim(),
                likes: parseCount(likesEl?.textContent || ''),
                collects: parseCount(collectsEl?.textContent || ''),
                commentTotal: totalFromHeader || totalFromBar || 0
            };
        },

        parseCommentEl(el, parentId) {
            const userEl = DOM.q(SEL.cAuthor, el);
            const authorTagEl = DOM.q(SEL.cAuthorTag, el);
            const contentEl = DOM.q(SEL.cContent, el);
            const likeEl = DOM.q(SEL.cLike, el);
            const replyEl = DOM.q(SEL.cReply, el);
            const dateBox = DOM.q(SEL.cDateBox, el);
            const locEl = DOM.q(SEL.cLocation, el);

            let dateStr = '';
            if (dateBox) {
                const spans = Array.from(dateBox.querySelectorAll('span'));
                const nonLoc = spans.find((sp) => !sp.classList.contains('location') && sp.textContent.trim());
                if (nonLoc) {
                    dateStr = nonLoc.textContent.trim();
                } else {
                    const locTxt = (locEl?.textContent || '').trim();
                    dateStr = dateBox.textContent.replace(locTxt, '').trim();
                }
            }

            const user = (userEl?.textContent || '').trim().replace(/\s*作者$/, '') || '匿名用户';
            const text = extractRichText(contentEl);
            // 直接读取 DOM 的 .tag.xhs-tag-author 徽标，避免同名用户（如多个 momo）误标作者
            const isAuthor = !!(authorTagEl && /作者/.test(authorTagEl.textContent || ''));
            const isSub = el.classList.contains('comment-item-sub');
            const id = el.id || hashId(`${parentId || 'root'}|${user}|${dateStr}|${text.slice(0, 60)}`);

            return {
                id,
                user,
                isAuthor,
                text,
                like: parseCount(likeEl?.textContent || ''),
                likeRaw: (likeEl?.textContent || '').trim() || '0',
                replyCount: parseCount(replyEl?.textContent || ''),
                date: dateStr,
                location: (locEl?.textContent || '').trim(),
                isTop: !!DOM.q(SEL.cTopLabel, el),
                isSub,
                parentId: parentId || null,
                pictures: Array.from(el.querySelectorAll(SEL.cPicture))
                    .map((img) => img.src)
                    .filter(Boolean)
            };
        }
    };

    const Store = {
        noteKey: '',
        meta: null,
        map: new Map(),
        order: [],

        reset(newKey = '') {
            this.noteKey = newKey;
            this.meta = null;
            this.map.clear();
            this.order = [];
        },

        refreshMeta() {
            const m = Parser.extractPostMeta();
            if (!this.meta) {
                this.meta = m;
            } else {
                this.meta = {
                    ...this.meta,
                    ...m,
                    title: m.title && m.title !== '未命名小红书笔记' ? m.title : this.meta.title,
                    body: m.body || this.meta.body,
                    rawDesc: m.rawDesc || this.meta.rawDesc,
                    tags: m.tags.length ? m.tags : this.meta.tags,
                    author: m.author !== '未知作者' ? m.author : this.meta.author,
                    publishTime: m.publishTime || this.meta.publishTime,
                    likes: Math.max(m.likes, this.meta.likes || 0),
                    collects: Math.max(m.collects, this.meta.collects || 0),
                    commentTotal: Math.max(m.commentTotal, this.meta.commentTotal || 0)
                };
            }
            return this.meta;
        },

        upsert(c) {
            const existed = this.map.has(c.id);
            if (!existed) {
                this.order.push(c.id);
                this.map.set(c.id, c);
                return true;
            }
            const prev = this.map.get(c.id);
            this.map.set(c.id, {
                ...prev,
                ...c,
                text: c.text || prev.text,
                isAuthor: c.isAuthor || prev.isAuthor,
                isTop: c.isTop || prev.isTop,
                parentId: prev.parentId || c.parentId
            });
            return false;
        },

        collect() {
            const root = DOM.getNoteRoot();
            if (!root) return 0;
            this.refreshMeta();

            let added = 0;
            const parents = DOM.qAll(SEL.parentComment, root);

            if (parents.length) {
                parents.forEach((pc) => {
                    const mainEl = pc.querySelector(':scope > ' + SEL.commentItem) ||
                        Array.from(pc.querySelectorAll(SEL.commentItem)).find((x) => !x.classList.contains('comment-item-sub'));
                    let mainId = null;
                    if (mainEl) {
                        const mainObj = Parser.parseCommentEl(mainEl, null);
                        mainId = mainObj.id;
                        if (this.upsert(mainObj)) added++;
                    }
                    const replyBox = pc.querySelector(SEL.replyBox);
                    if (replyBox) {
                        replyBox.querySelectorAll(SEL.commentItem).forEach((subEl) => {
                            const subObj = Parser.parseCommentEl(subEl, mainId);
                            subObj.isSub = true;
                            if (this.upsert(subObj)) added++;
                        });
                    }
                });
            } else {
                const container = DOM.q(SEL.commentsContainer, root);
                if (container) {
                    container.querySelectorAll(SEL.commentItem).forEach((el) => {
                        if (this.upsert(Parser.parseCommentEl(el, null))) added++;
                    });
                }
            }
            return added;
        },

        orderedValues() {
            return this.order.map((id) => this.map.get(id)).filter(Boolean);
        },

        roots() {
            return this.orderedValues().filter((c) => !c.isSub);
        },

        childrenOf(rootId) {
            return this.orderedValues().filter((c) => c.isSub && c.parentId === rootId);
        },

        stats() {
            const all = this.orderedValues();
            const subs = all.filter((c) => c.isSub).length;
            return {
                total: all.length,
                roots: all.length - subs,
                subs,
                pageTotal: this.meta?.commentTotal || 0
            };
        }
    };

    // ============================================================
    // 5. 采集引擎（自动滚动 + 防风控随机延迟多级展开 + AbortController 中断）
    // ============================================================
    const Engine = {
        running: false,
        abortController: null,
        expandClicks: 0,
        round: 0,

        /** 动态定位当前视口下真正的滚动容器（适配桌面双栏 .note-scroller 与窄屏 #noteContainer） */
        findScroller() {
            const root = DOM.getNoteRoot();
            if (!root) return document.scrollingElement || document.documentElement;

            let node = DOM.q(SEL.commentsContainer, root) || root;
            while (node && node !== document.body && node !== document.documentElement) {
                const oy = getComputedStyle(node).overflowY;
                if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && node.scrollHeight > node.clientHeight + 20) {
                    return node;
                }
                node = node.parentElement;
            }
            for (const s of SEL.scroller) {
                const el = s.startsWith('#') ? document.querySelector(s) : root.querySelector(s);
                if (el && el.scrollHeight > el.clientHeight + 20) return el;
            }
            return document.scrollingElement || document.documentElement;
        },

        /** 查找下一个待点击的“展开 N 条回复 / 展开更多回复”按钮（支持同一节点多页连续展开） */
        findNextExpandBtn() {
            const root = DOM.getNoteRoot();
            if (!root) return null;
            const btns = DOM.qAll(SEL.showMore, root);
            for (const btn of btns) {
                if (!DOM.isVisible(btn)) continue;
                const txt = (btn.textContent || '').trim();
                if (!/展开\s*(?:\d+\s*条|更多)?\s*回复/.test(txt)) continue;
                const clicks = Number(btn.dataset.xhsCproClicks || '0');
                const lastTxt = btn.dataset.xhsCproLastTxt || '';
                const sameCount = Number(btn.dataset.xhsCproSame || '0');
                if (clicks >= 25 || (txt === lastTxt && sameCount >= 2)) continue;
                return btn;
            }
            return null;
        },

        isEndVisible() {
            const root = DOM.getNoteRoot();
            if (!root) return false;
            const endEl = DOM.q(SEL.endMarker, root);
            if (!endEl || !DOM.isVisible(endEl)) return false;
            const txt = (endEl.textContent || '').trim();
            return /THE END|没有更多|到底了|登录查看全部/i.test(txt);
        },

        randomSleep(min, max) {
            const signal = this.abortController?.signal;
            const low = Math.max(100, Math.min(min, max));
            const high = Math.max(low, max);
            const ms = Math.floor(Math.random() * (high - low + 1)) + low;
            return new Promise((resolve, reject) => {
                if (signal?.aborted) {
                    reject(new DOMException('Aborted', 'AbortError'));
                    return;
                }
                const t = setTimeout(resolve, ms);
                if (signal) {
                    signal.addEventListener('abort', () => {
                        clearTimeout(t);
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                }
            });
        },

        async start(onUpdate, onDone) {
            if (this.running) return;
            this.running = true;
            this.abortController = new AbortController();
            this.expandClicks = 0;
            this.round = 0;

            let idle = 0;
            let status = 'done';

            try {
                Store.collect();
                onUpdate({ phase: '启动中', round: 0, expandClicks: 0, stats: Store.stats() });

                while (this.running && this.round < Config.maxRounds) {
                    if (this.abortController.signal.aborted) {
                        throw new DOMException('Aborted', 'AbortError');
                    }
                    this.round++;
                    let addedThisRound = 0;
                    let didExpand = false;

                    // 步骤 A：逐个展开当前 DOM 中可点击的“展开回复”（带随机防风控延迟）
                    if (Config.autoExpand) {
                        while (this.expandClicks < Config.maxExpand) {
                            if (this.abortController.signal.aborted) {
                                throw new DOMException('Aborted', 'AbortError');
                            }
                            const btn = this.findNextExpandBtn();
                            if (!btn) break;

                            const beforeTxt = (btn.textContent || '').trim();
                            const prevClicks = Number(btn.dataset.xhsCproClicks || '0');
                            const prevSame = Number(btn.dataset.xhsCproSame || '0');
                            btn.dataset.xhsCproClicks = String(prevClicks + 1);
                            btn.dataset.xhsCproSame = btn.dataset.xhsCproLastTxt === beforeTxt ? String(prevSame + 1) : '0';
                            btn.dataset.xhsCproLastTxt = beforeTxt;

                            btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
                            btn.click();
                            this.expandClicks++;
                            didExpand = true;

                            onUpdate({
                                phase: `展开回复 (${this.expandClicks}/${Config.maxExpand})`,
                                round: this.round,
                                expandClicks: this.expandClicks,
                                stats: Store.stats()
                            });

                            await this.randomSleep(Config.delayMin, Config.delayMax);
                            addedThisRound += Store.collect();

                            // 单轮连续展开 3 次后切回主滚动，避免超长热楼阻塞
                            if (this.expandClicks % 3 === 0) break;
                        }
                    }

                    addedThisRound += Store.collect();

                    // 步骤 B：向下滚动真实滚动容器加载新一级评论
                    let atBottom = true;
                    if (Config.autoScroll) {
                        const sc = this.findScroller();
                        const prevTop = sc.scrollTop;
                        const maxTop = Math.max(0, sc.scrollHeight - sc.clientHeight);
                        atBottom = prevTop >= maxTop - 16;

                        if (!atBottom) {
                            sc.scrollTop = Math.min(prevTop + Config.scrollStep, sc.scrollHeight);
                        } else {
                            sc.scrollTop = sc.scrollHeight;
                        }

                        onUpdate({
                            phase: `第 ${this.round} 轮滚动采集中`,
                            round: this.round,
                            expandClicks: this.expandClicks,
                            stats: Store.stats()
                        });

                        await this.randomSleep(
                            Math.min(Config.delayMin, 1200),
                            Math.min(Config.delayMax, 1800)
                        );
                        addedThisRound += Store.collect();
                    } else {
                        if (!didExpand) break;
                    }

                    if (addedThisRound === 0 && !didExpand) {
                        idle++;
                    } else {
                        idle = 0;
                    }

                    const noPendingExpand = !Config.autoExpand || this.expandClicks >= Config.maxExpand || !this.findNextExpandBtn();
                    const endReached = this.isEndVisible();

                    if (atBottom && noPendingExpand && (idle >= Config.idleRounds || (endReached && idle >= 2))) {
                        status = this.expandClicks >= Config.maxExpand && Config.autoExpand && this.findNextExpandBtn()
                            ? 'expand_limit'
                            : 'done';
                        break;
                    }
                }

                if (this.round >= Config.maxRounds) status = 'round_limit';
            } catch (err) {
                if (err && err.name === 'AbortError') {
                    status = 'aborted';
                } else {
                    console.error('[XHS Collector Pro] Engine error:', err);
                    status = 'error';
                }
            } finally {
                Store.collect();
                this.running = false;
                this.abortController = null;
                onDone(status, {
                    round: this.round,
                    expandClicks: this.expandClicks,
                    stats: Store.stats()
                });
            }
        },

        stop() {
            if (this.abortController) {
                this.abortController.abort();
            }
            this.running = false;
        }
    };

    // ============================================================
    // 6. 多格式导出层（.md / .json / .tsv + 复制剪贴板 + 含完整帖子正文）
    // ============================================================
    const Exporter = {
        buildFilteredData() {
            Store.collect();
            const meta = Store.meta || Parser.extractPostMeta();
            const minLikes = Number(Config.minLikes) || 0;
            const keepAuthor = !!Config.alwaysKeepAuthor;

            const roots = Store.roots();
            const keptThreads = [];
            let rawTotal = 0;
            let keptTotal = 0;
            let filteredOut = 0;

            roots.forEach((root, idx) => {
                rawTotal++;
                const kids = Store.childrenOf(root.id);
                const keptKids = [];

                kids.forEach((k) => {
                    rawTotal++;
                    const pass = k.like >= minLikes || (keepAuthor && k.isAuthor);
                    if (pass) {
                        keptKids.push(k);
                        keptTotal++;
                    } else {
                        filteredOut++;
                    }
                });

                const rootPass = root.like >= minLikes || (keepAuthor && root.isAuthor);
                if (rootPass || keptKids.length > 0) {
                    keptTotal++;
                    keptThreads.push({
                        ...root,
                        floor: idx + 1,
                        keptAsContext: !rootPass && keptKids.length > 0,
                        replies: keptKids
                    });
                } else {
                    filteredOut++;
                }
            });

            return {
                meta: {
                    ...meta,
                    exportDate: new Date().toISOString(),
                    filter: { minLikes, alwaysKeepAuthor: keepAuthor, includePostBody: !!Config.includePostBody }
                },
                stats: {
                    pageTotalComments: meta.commentTotal || 0,
                    collectedComments: rawTotal,
                    exportedComments: keptTotal,
                    exportedRoots: keptThreads.length,
                    exportedSubs: keptTotal - keptThreads.length,
                    filteredOut
                },
                comments: keptThreads
            };
        },

        toMarkdown(dataset) {
            const { meta, stats, comments } = dataset;
            const lines = [];

            lines.push(`# ${meta.title}`);
            lines.push('');

            if (Config.includePostBody) {
                const metaBits = [
                    `**作者**：${meta.author}`,
                    meta.publishTime ? `**时间**：${meta.publishTime}` : '',
                    `**互动**：👍 ${meta.likes} · ⭐ ${meta.collects} · 💬 ${meta.commentTotal || stats.collectedComments}`,
                    meta.url ? `**链接**：${meta.url}` : ''
                ].filter(Boolean);
                metaBits.forEach((b) => lines.push(`> ${b}`));
                lines.push('');

                lines.push('## 帖子正文');
                lines.push('');
                lines.push(meta.body || '（无正文文字，可能为纯图/视频笔记）');
                lines.push('');
                if (meta.tags && meta.tags.length) {
                    lines.push(`**话题标签**：${meta.tags.join(' ')}`);
                    lines.push('');
                }
                lines.push('---');
                lines.push('');
            }

            lines.push('## 评论区');
            lines.push('');
            const filterHint = meta.filter.minLikes > 0
                ? ` · 过滤条件：赞≥${meta.filter.minLikes}${meta.filter.alwaysKeepAuthor ? '（含作者回复）' : ''}`
                : '';
            lines.push(`> 页面显示共 ${stats.pageTotalComments || '?'} 条 · 已导出 ${stats.exportedComments} 条（根评论 ${stats.exportedRoots} / 跟评 ${stats.exportedSubs}${stats.filteredOut ? ` / 已滤除 ${stats.filteredOut}` : ''}）${filterHint} · 导出于 ${new Date().toLocaleString()}`);
            lines.push('');

            if (!comments.length) {
                lines.push('（暂无符合条件的评论）');
            } else {
                comments.forEach((c, i) => {
                    const authorBadge = c.isAuthor ? ' `作者`' : '';
                    const ctxBadge = c.keptAsContext ? ' `上下文保留`' : '';
                    const flags = [c.isTop ? '📌 置顶' : '', c.location, c.date].filter(Boolean).join(' · ');
                    lines.push(`### ${i + 1}. ${c.user}${authorBadge}${ctxBadge}`);
                    lines.push(`👍 ${c.like} · 💬 ${c.replyCount}${flags ? ' · ' + flags : ''}`);
                    lines.push('');
                    lines.push(c.text || '（无正文）');
                    if (c.pictures && c.pictures.length) {
                        lines.push(`（附图 ${c.pictures.length} 张）`);
                    }
                    lines.push('');

                    if (c.replies && c.replies.length) {
                        c.replies.forEach((k) => {
                            const kAuthor = k.isAuthor ? ' `作者`' : '';
                            const kFlags = [k.location, k.date].filter(Boolean).join(' · ');
                            const kPic = k.pictures && k.pictures.length ? `（附图 ${k.pictures.length} 张）` : '';
                            const kText = (k.text || '（无正文）').replace(/\n/g, ' ');
                            lines.push(`- **${k.user}**${kAuthor} 👍${k.like}${kFlags ? ' · ' + kFlags : ''}：${kText}${kPic}`);
                        });
                        lines.push('');
                    }
                });
            }

            return lines.join('\n');
        },

        toJSON(dataset) {
            const payload = Config.includePostBody
                ? dataset
                : { ...dataset, meta: { ...dataset.meta, body: undefined, rawDesc: undefined } };
            return JSON.stringify(payload, null, 2);
        },

        toTSV(dataset) {
            const { meta, comments } = dataset;
            const esc = (s) => String(s ?? '').replace(/[\t\r\n]+/g, ' ');
            const rows = ['层级\t作者标记\t用户名\t点赞\t回复数\t时间\t地区\t内容\t置顶'];
            if (Config.includePostBody) {
                rows.push(`帖子正文\t作者\t${esc(meta.author)}\t${meta.likes}\t${meta.commentTotal}\t${esc(meta.publishTime)}\t\t${esc(meta.title + ' | ' + meta.body)}\t`);
            }
            comments.forEach((c) => {
                rows.push(`根评论\t${c.isAuthor ? '作者' : ''}\t${esc(c.user)}\t${c.like}\t${c.replyCount}\t${esc(c.date)}\t${esc(c.location)}\t${esc(c.text)}\t${c.isTop ? '是' : ''}`);
                (c.replies || []).forEach((k) => {
                    rows.push(`　└ 跟评\t${k.isAuthor ? '作者' : ''}\t${esc(k.user)}\t${k.like}\t${k.replyCount}\t${esc(k.date)}\t${esc(k.location)}\t${esc(k.text)}\t`);
                });
            });
            return rows.join('\n');
        },

        makeFilename(meta, ext) {
            const safeTitle = (meta.title || '小红书笔记')
                .replace(/[\\/:*?"<>|\r\n]+/g, '_')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 60);
            const suffix = meta.noteId ? `_${meta.noteId.slice(-6)}` : '';
            return `${safeTitle}${suffix}_笔记与评论.${ext}`;
        },

        downloadFile(content, filename, mimeType, addBom = false) {
            const payload = addBom ? '\uFEFF' + content : content;
            const blob = new Blob([payload], { type: mimeType });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            setTimeout(() => {
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
            }, 150);
        }
    };

    // ============================================================
    // 7. Shadow DOM 隔离 UI（拖拽面板 / 悬浮球 / Toast / 设置弹窗）
    // ============================================================
    const UI = {
        host: null,
        root: null,
        el: {},
        dragging: false,
        dragOffset: { x: 0, y: 0 },
        modalOpen: false,

        mount() {
            if (this.host) return;
            this.host = document.createElement('div');
            this.host.id = 'xhs-collector-pro-host';
            this.root = this.host.attachShadow({ mode: 'open' });
            this.root.appendChild(this.buildStyle());
            this.root.appendChild(this.buildTemplate());
            document.body.appendChild(this.host);
            this.bind();
            this.restorePos();
            this.applyCollapsedState();
        },

        buildStyle() {
            const s = document.createElement('style');
            s.textContent = `
                :host { all: initial; }
                * { box-sizing: border-box; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; }

                #wrap {
                    position: fixed; right: 20px; bottom: 88px; z-index: 2147483000;
                    display: none; flex-direction: column; align-items: flex-end;
                    user-select: none;
                }
                #wrap.visible { display: flex; }

                #ball {
                    position: relative; width: 52px; height: 52px; border-radius: 50%;
                    display: none; align-items: center; justify-content: center; cursor: pointer;
                    color: #fff; font-size: 12.5px; font-weight: 700;
                    background: linear-gradient(135deg, #ff5a79 0%, #ff2442 100%);
                    box-shadow: 0 6px 20px rgba(255, 36, 66, 0.38);
                    transition: transform .18s ease;
                }
                #ball:hover { transform: scale(1.05); }
                #wrap.collapsed #ball { display: flex; }
                #wrap.collapsed #panel { display: none; }

                #badge {
                    position: absolute; top: -5px; right: -5px; min-width: 20px; height: 20px;
                    padding: 0 5px; border-radius: 10px; border: 2px solid #fff;
                    background: #1f2329; color: #fff; font-size: 11px; font-weight: 600;
                    display: flex; align-items: center; justify-content: center;
                }

                #panel {
                    width: 304px; background: rgba(255, 255, 255, 0.98); color: #1f2329;
                    border: 1px solid rgba(0, 0, 0, 0.08); border-radius: 14px;
                    box-shadow: 0 14px 38px rgba(0, 0, 0, 0.16);
                    overflow: hidden; backdrop-filter: blur(8px);
                }
                .drag-bar {
                    display: flex; align-items: center; justify-content: space-between;
                    padding: 9px 12px; background: linear-gradient(135deg, #ff4d6d 0%, #ff2442 100%);
                    color: #fff; cursor: move;
                }
                .drag-title { font-size: 13px; font-weight: 700; display: flex; align-items: center; gap: 6px; }
                .drag-actions { display: flex; gap: 4px; }
                .icon-btn {
                    background: rgba(255,255,255,0.2); color: #fff; border: none; border-radius: 6px;
                    width: 24px; height: 24px; cursor: pointer; font-size: 13px;
                    display: flex; align-items: center; justify-content: center;
                    transition: background .15s;
                }
                .icon-btn:hover { background: rgba(255,255,255,0.35); }

                .body { padding: 12px; }

                .note-preview {
                    font-size: 11.5px; color: #4e5969; background: #f7f8fa;
                    border-radius: 8px; padding: 6px 9px; margin-bottom: 9px;
                    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
                    border-left: 3px solid #ff2442;
                }

                .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-bottom: 8px; }
                .stat { background: #f7f8fa; border-radius: 8px; padding: 6px 4px; text-align: center; }
                .stat b { display: block; font-size: 15px; color: #ff2442; line-height: 1.3; }
                .stat i { font-style: normal; font-size: 10.5px; color: #86909c; }

                .meta-row {
                    display: flex; justify-content: space-between; align-items: center;
                    font-size: 11px; color: #86909c; margin-bottom: 5px;
                }
                .bar { height: 5px; background: #f0f1f3; border-radius: 3px; overflow: hidden; margin-bottom: 10px; }
                .bar > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, #ff5c7a, #ff2442); transition: width .25s ease; }

                .row { display: flex; gap: 6px; margin-bottom: 6px; }
                .btn {
                    flex: 1; padding: 8px 8px; border: none; border-radius: 8px;
                    font-size: 12.5px; font-weight: 600; cursor: pointer;
                    transition: all .15s ease; display: flex; align-items: center; justify-content: center; gap: 4px;
                }
                .btn:disabled { opacity: 0.5; cursor: not-allowed; }
                .btn-primary { background: #ff2442; color: #fff; }
                .btn-primary:hover:not(:disabled) { background: #e61e3c; }
                .btn-primary.running { background: #1f2329; animation: pulse 1.2s infinite; }
                .btn-export { background: #eef6ff; color: #1d4ed8; }
                .btn-export:hover:not(:disabled) { background: #dbeafe; }
                .btn-ghost { background: #f2f3f5; color: #1f2329; font-weight: 500; }
                .btn-ghost:hover:not(:disabled) { background: #e5e6eb; }

                .foot { display: flex; justify-content: space-between; align-items: center; margin-top: 4px; }
                .link-btn {
                    background: none; border: none; color: #86909c; font-size: 11px;
                    cursor: pointer; padding: 2px 4px;
                }
                .link-btn:hover { color: #ff2442; }

                .status-text {
                    margin-top: 6px; font-size: 11px; color: #6b7280; line-height: 1.45;
                    min-height: 16px; word-break: break-word;
                }

                #toasts {
                    position: fixed; top: 20px; left: 50%; transform: translateX(-50%);
                    z-index: 2147483600; display: flex; flex-direction: column; gap: 8px;
                    pointer-events: none;
                }
                .toast {
                    padding: 10px 18px; border-radius: 8px; font-size: 13px; font-weight: 500;
                    color: #fff; box-shadow: 0 6px 20px rgba(0,0,0,0.18);
                    opacity: 0; transform: translateY(-8px); transition: all .2s ease;
                    max-width: 440px; text-align: center;
                }
                .toast.show { opacity: 1; transform: translateY(0); }
                .toast.success { background: #10b981; }
                .toast.error { background: #ef4444; }
                .toast.info { background: #2563eb; }

                #modal-bg {
                    position: fixed; inset: 0; background: rgba(0,0,0,0.48);
                    z-index: 2147483500; display: none; align-items: center; justify-content: center;
                }
                #modal-bg.open { display: flex; }
                .modal {
                    width: 400px; max-width: 92vw; max-height: 86vh; overflow-y: auto;
                    background: #fff; color: #1f2329; border-radius: 14px;
                    box-shadow: 0 20px 50px rgba(0,0,0,0.25);
                }
                .modal-hdr {
                    display: flex; justify-content: space-between; align-items: center;
                    padding: 14px 18px; border-bottom: 1px solid #eef0f3;
                }
                .modal-hdr h3 { margin: 0; font-size: 15px; }
                .modal-close { background: none; border: none; font-size: 22px; color: #86909c; cursor: pointer; }
                .modal-body { padding: 14px 18px; }
                .fg { margin-bottom: 12px; }
                .fg label { display: block; font-size: 12.5px; font-weight: 600; margin-bottom: 4px; color: #334155; }
                .fg input[type="number"] {
                    width: 100%; padding: 7px 10px; border: 1px solid #d1d5db; border-radius: 7px;
                    font-size: 13px; color: #1f2329; background: #fff;
                }
                .fg-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
                .fg-chk label { display: flex; align-items: center; gap: 8px; font-weight: 500; cursor: pointer; margin-bottom: 2px; }
                .fg-chk input[type="checkbox"] { width: 16px; height: 16px; accent-color: #ff2442; }
                .fg-hint { font-size: 11px; color: #94a3b8; display: block; margin-top: 2px; }
                .modal-ftr {
                    display: flex; justify-content: flex-end; gap: 8px;
                    padding: 12px 18px; border-top: 1px solid #eef0f3;
                }
                .modal-ftr .btn { flex: 0 0 auto; padding: 7px 16px; }

                @keyframes pulse {
                    0%, 100% { box-shadow: 0 0 0 0 rgba(255, 36, 66, 0.45); }
                    50% { box-shadow: 0 0 0 7px rgba(255, 36, 66, 0); }
                }

                @media (prefers-color-scheme: dark) {
                    #panel, .modal { background: #20232a; color: #e5e7eb; border-color: rgba(255,255,255,0.1); }
                    .note-preview, .stat { background: #2a2e37; color: #cbd5e1; }
                    .btn-ghost { background: #2a2e37; color: #e5e7eb; }
                    .btn-ghost:hover:not(:disabled) { background: #373c47; }
                    .btn-export { background: #1e3a5f; color: #93c5fd; }
                    .btn-export:hover:not(:disabled) { background: #1d4ed8; color: #fff; }
                    .modal-hdr, .modal-ftr { border-color: #333842; }
                    .fg label { color: #cbd5e1; }
                    .fg input[type="number"] { background: #2a2e37; color: #e5e7eb; border-color: #3f4654; }
                }
            `;
            return s;
        },

        buildTemplate() {
            const div = document.createElement('div');
            div.innerHTML = `
                <div id="toasts"></div>
                <div id="wrap">
                    <div id="ball" title="点击展开小红书采集面板">采集<span id="badge">0</span></div>
                    <div id="panel">
                        <div class="drag-bar" id="drag-handle" title="按住拖动位置">
                            <span class="drag-title">☰ 小红书采集助手 Pro</span>
                            <div class="drag-actions">
                                <button class="icon-btn" id="btn-settings" title="设置 (Alt+S)">⚙</button>
                                <button class="icon-btn" id="btn-collapse" title="收起为悬浮球">—</button>
                            </div>
                        </div>
                        <div class="body">
                            <div class="note-preview" id="note-preview">等待检测笔记正文…</div>
                            <div class="stats">
                                <div class="stat"><b id="n-root">0</b><i>根评论</i></div>
                                <div class="stat"><b id="n-sub">0</b><i>跟评</i></div>
                                <div class="stat"><b id="n-all">0</b><i>合计</i></div>
                            </div>
                            <div class="meta-row">
                                <span id="post-stats">正文未抓取</span>
                                <span id="page-total"></span>
                            </div>
                            <div class="bar"><i id="progress"></i></div>
                            <div class="row">
                                <button class="btn btn-primary" id="btn-run">▶ 开始自动采集</button>
                            </div>
                            <div class="row">
                                <button class="btn btn-export" id="btn-export-md">⬇ 导出 MD</button>
                                <button class="btn btn-export" id="btn-export-json">⬇ 导出 JSON</button>
                            </div>
                            <div class="row">
                                <button class="btn btn-ghost" id="btn-copy-md">📋 复制 MD</button>
                                <button class="btn btn-ghost" id="btn-export-tsv">⬇ 导出 TSV</button>
                            </div>
                            <div class="foot">
                                <button class="link-btn" id="btn-clear">清空缓存</button>
                                <button class="link-btn" id="btn-diag">自检 DOM 选择器</button>
                            </div>
                            <div class="status-text" id="status">一键自动向下滚动并随机延迟展开全部楼中楼，导出含完整正文。</div>
                        </div>
                    </div>
                </div>
                <div id="modal-bg">
                    <div class="modal">
                        <div class="modal-hdr">
                            <h3>采集与导出设置</h3>
                            <button class="modal-close" id="m-close">&times;</button>
                        </div>
                        <div class="modal-body">
                            <div class="fg fg-chk">
                                <label><input type="checkbox" id="cfg-autoScroll"><span>自动向下滚动加载全部评论</span></label>
                                <label><input type="checkbox" id="cfg-autoExpand"><span>自动展开楼中楼（含多页“展开更多回复”）</span></label>
                                <label><input type="checkbox" id="cfg-includePostBody"><span>导出包含帖子标题、完整正文、标签与互动数据</span></label>
                                <label><input type="checkbox" id="cfg-alwaysKeepAuthor"><span>按点赞过滤时始终保留帖主（作者）回复</span></label>
                            </div>
                            <div class="fg-grid">
                                <div class="fg">
                                    <label for="cfg-maxExpand">最大展开点击次数</label>
                                    <input type="number" id="cfg-maxExpand" min="1" max="500">
                                    <span class="fg-hint">防风控上限，默认 80</span>
                                </div>
                                <div class="fg">
                                    <label for="cfg-minLikes">导出最低点赞数</label>
                                    <input type="number" id="cfg-minLikes" min="0" max="100000">
                                    <span class="fg-hint">0 表示全部导出</span>
                                </div>
                            </div>
                            <div class="fg-grid">
                                <div class="fg">
                                    <label for="cfg-delayMin">最小随机延迟 (ms)</label>
                                    <input type="number" id="cfg-delayMin" min="200" max="10000">
                                </div>
                                <div class="fg">
                                    <label for="cfg-delayMax">最大随机延迟 (ms)</label>
                                    <input type="number" id="cfg-delayMax" min="300" max="15000">
                                </div>
                            </div>
                            <div class="fg-grid">
                                <div class="fg">
                                    <label for="cfg-scrollStep">单次滚动步长 (px)</label>
                                    <input type="number" id="cfg-scrollStep" min="200" max="2000">
                                </div>
                                <div class="fg">
                                    <label for="cfg-idleRounds">底部无新增结束轮次</label>
                                    <input type="number" id="cfg-idleRounds" min="2" max="20">
                                </div>
                            </div>
                            <div class="fg fg-chk">
                                <label><input type="checkbox" id="cfg-shortcutsEnabled"><span>启用快捷键</span></label>
                                <span class="fg-hint">Alt+R 采集/停止 · Alt+M 导出MD · Alt+J 导出JSON · Alt+C 复制MD · Alt+S 设置 · Esc 停止</span>
                            </div>
                        </div>
                        <div class="modal-ftr">
                            <button class="btn btn-ghost" id="m-cancel">取消</button>
                            <button class="btn btn-primary" id="m-save">保存设置</button>
                        </div>
                    </div>
                </div>
            `;
            return div;
        },

        bind() {
            const $ = (id) => this.root.getElementById(id);
            this.el = {
                toasts: $('toasts'), wrap: $('wrap'), ball: $('ball'), badge: $('badge'),
                panel: $('panel'), dragHandle: $('drag-handle'),
                notePreview: $('note-preview'), postStats: $('post-stats'), pageTotal: $('page-total'),
                nRoot: $('n-root'), nSub: $('n-sub'), nAll: $('n-all'), progress: $('progress'),
                run: $('btn-run'), exportMd: $('btn-export-md'), exportJson: $('btn-export-json'),
                copyMd: $('btn-copy-md'), exportTsv: $('btn-export-tsv'),
                clear: $('btn-clear'), diag: $('btn-diag'), status: $('status'),
                settings: $('btn-settings'), collapse: $('btn-collapse'),
                modalBg: $('modal-bg'), mClose: $('m-close'), mCancel: $('m-cancel'), mSave: $('m-save')
            };

            this.el.collapse.onclick = () => { Config.collapsed = true; this.applyCollapsedState(); };
            this.el.ball.onclick = () => { Config.collapsed = false; this.applyCollapsedState(); this.refresh(); };

            this.el.dragHandle.addEventListener('mousedown', (e) => {
                if (e.target.closest('button')) return;
                this.dragging = true;
                const rect = this.el.wrap.getBoundingClientRect();
                this.dragOffset = { x: e.clientX - rect.left, y: e.clientY - rect.top };
                e.preventDefault();
            });
            document.addEventListener('mousemove', (e) => {
                if (!this.dragging) return;
                const rect = this.el.wrap.getBoundingClientRect();
                const x = Math.max(0, Math.min(e.clientX - this.dragOffset.x, window.innerWidth - rect.width));
                const y = Math.max(0, Math.min(e.clientY - this.dragOffset.y, window.innerHeight - rect.height));
                this.el.wrap.style.left = x + 'px';
                this.el.wrap.style.top = y + 'px';
                this.el.wrap.style.right = 'auto';
                this.el.wrap.style.bottom = 'auto';
            });
            document.addEventListener('mouseup', () => {
                if (!this.dragging) return;
                this.dragging = false;
                const rect = this.el.wrap.getBoundingClientRect();
                Config.panelPos = { x: Math.round(rect.left), y: Math.round(rect.top) };
            });

            this.el.run.onclick = () => this.toggleCollect();
            this.el.exportMd.onclick = () => this.doExport('md');
            this.el.exportJson.onclick = () => this.doExport('json');
            this.el.exportTsv.onclick = () => this.doExport('tsv');
            this.el.copyMd.onclick = () => this.doCopyMd();
            this.el.clear.onclick = () => {
                Engine.stop();
                Store.reset(Router.currentNoteKey());
                Store.collect();
                this.refresh();
                this.toast('已清空并重新扫描当前可见内容', 'info');
            };
            this.el.diag.onclick = () => this.diagnose();

            this.el.settings.onclick = () => this.openModal();
            this.el.mClose.onclick = () => this.closeModal();
            this.el.mCancel.onclick = () => this.closeModal();
            this.el.mSave.onclick = () => this.saveModal();
            this.el.modalBg.addEventListener('click', (e) => {
                if (e.target === this.el.modalBg) this.closeModal();
            });
        },

        restorePos() {
            const p = Config.panelPos;
            if (p && typeof p.x === 'number' && typeof p.y === 'number') {
                const x = Math.max(0, Math.min(p.x, window.innerWidth - 80));
                const y = Math.max(0, Math.min(p.y, window.innerHeight - 80));
                this.el.wrap.style.left = x + 'px';
                this.el.wrap.style.top = y + 'px';
                this.el.wrap.style.right = 'auto';
                this.el.wrap.style.bottom = 'auto';
            }
        },

        applyCollapsedState() {
            this.el.wrap.classList.toggle('collapsed', !!Config.collapsed);
        },

        show() {
            if (!this.host) this.mount();
            this.el.wrap.classList.add('visible');
            this.refresh();
        },

        hide() {
            if (this.host) this.el.wrap.classList.remove('visible');
        },

        toast(msg, type = 'info', duration = 3200) {
            if (!this.el.toasts) return;
            const node = document.createElement('div');
            node.className = `toast ${type}`;
            node.textContent = msg;
            this.el.toasts.appendChild(node);
            requestAnimationFrame(() => node.classList.add('show'));
            setTimeout(() => {
                node.classList.remove('show');
                setTimeout(() => node.remove(), 220);
            }, duration);
        },

        refresh(statusText) {
            if (!this.host) return;
            const meta = Store.meta || Parser.extractPostMeta();
            const s = Store.stats();
            this.el.badge.textContent = s.total > 999 ? '999+' : String(s.total);
            this.el.nRoot.textContent = String(s.roots);
            this.el.nSub.textContent = String(s.subs);
            this.el.nAll.textContent = String(s.total);
            this.el.notePreview.textContent = `📄 ${meta.title}（@${meta.author}）`;
            this.el.notePreview.title = `${meta.title}\n作者：${meta.author}\n正文长度：${(meta.body || '').length} 字`;
            this.el.postStats.textContent = `正文 ${(meta.body || '').length}字 · 👍${meta.likes} ⭐${meta.collects}`;
            this.el.pageTotal.textContent = s.pageTotal ? `页面共 ${s.pageTotal} 条` : '';
            this.el.progress.style.width = s.pageTotal
                ? Math.min(100, Math.round((s.total / s.pageTotal) * 100)) + '%'
                : (s.total > 0 ? '100%' : '0%');
            if (statusText) this.el.status.textContent = statusText;
        },

        toggleCollect() {
            if (Engine.running) {
                Engine.stop();
                this.el.status.textContent = '正在停止采集…';
                return;
            }
            this.el.run.classList.add('running');
            this.el.run.textContent = '■ 停止采集 (Esc)';
            this.toast('开始自动滚动并展开评论，请保持页面可见', 'info', 2200);

            Engine.start(
                ({ phase, stats }) => {
                    this.refresh(`${phase} · 已采集 ${stats.total} 条（根 ${stats.roots} / 跟评 ${stats.subs}）`);
                },
                (status, { round, expandClicks, stats }) => {
                    this.el.run.classList.remove('running');
                    this.el.run.textContent = '▶ 开始自动采集';

                    const msgMap = {
                        done: `采集完成！共 ${stats.total} 条评论（根 ${stats.roots} / 跟评 ${stats.subs}），展开 ${expandClicks} 次`,
                        expand_limit: `已达最大展开上限 (${expandClicks} 次)，已采集 ${stats.total} 条，可在设置调大上限`,
                        round_limit: `已达最大滚动轮次 (${round})，已采集 ${stats.total} 条`,
                        aborted: `已手动停止，当前保留 ${stats.total} 条评论，可直接导出`,
                        error: `采集过程中发生异常，已保留 ${stats.total} 条评论`
                    };
                    const txt = msgMap[status] || `结束，已采集 ${stats.total} 条`;
                    this.refresh(txt);
                    this.toast(txt, status === 'error' ? 'error' : (status === 'done' ? 'success' : 'info'), 4000);
                }
            );
        },

        doExport(format) {
            try {
                const dataset = Exporter.buildFilteredData();
                if (!Config.includePostBody && dataset.stats.exportedComments === 0) {
                    this.toast('暂无可导出评论，请先点击「开始自动采集」', 'error');
                    return;
                }
                let content = '';
                let mime = 'text/plain;charset=utf-8';
                let label = '';
                let addBom = false;
                if (format === 'md') {
                    content = Exporter.toMarkdown(dataset);
                    mime = 'text/markdown;charset=utf-8';
                    label = 'Markdown';
                } else if (format === 'json') {
                    content = Exporter.toJSON(dataset);
                    mime = 'application/json;charset=utf-8';
                    label = 'JSON';
                } else {
                    content = Exporter.toTSV(dataset);
                    mime = 'text/tab-separated-values;charset=utf-8';
                    label = 'TSV';
                    addBom = true;
                }
                const filename = Exporter.makeFilename(dataset.meta, format);
                Exporter.downloadFile(content, filename, mime, addBom);

                const bodyPart = Config.includePostBody ? `含正文(${(dataset.meta.body || '').length}字) + ` : '';
                const summary = `已导出 ${label}：${bodyPart}${dataset.stats.exportedComments} 条评论（根 ${dataset.stats.exportedRoots} / 跟评 ${dataset.stats.exportedSubs}）`;
                this.refresh(`${summary} → ${filename}`);
                this.toast(summary, 'success', 3800);
                GMBridge.notify('小红书采集导出完成', `${summary}\n文件名：${filename}`);
            } catch (e) {
                console.error('[XHS Collector Pro] Export failed:', e);
                this.toast('导出失败，请查看控制台日志', 'error');
            }
        },

        async doCopyMd() {
            try {
                const dataset = Exporter.buildFilteredData();
                const md = Exporter.toMarkdown(dataset);
                await GMBridge.copyText(md);
                const summary = `已复制 Markdown 到剪贴板：${Config.includePostBody ? '含正文 + ' : ''}${dataset.stats.exportedComments} 条评论`;
                this.refresh(summary);
                this.toast(summary, 'success', 3200);
            } catch (e) {
                console.error('[XHS Collector Pro] Copy failed:', e);
                this.toast('复制失败，请使用「导出 MD」直接下载文件', 'error');
            }
        },

        openModal() {
            const $ = (id) => this.root.getElementById(id);
            $('cfg-autoScroll').checked = !!Config.autoScroll;
            $('cfg-autoExpand').checked = !!Config.autoExpand;
            $('cfg-includePostBody').checked = !!Config.includePostBody;
            $('cfg-alwaysKeepAuthor').checked = !!Config.alwaysKeepAuthor;
            $('cfg-maxExpand').value = Config.maxExpand;
            $('cfg-minLikes').value = Config.minLikes;
            $('cfg-delayMin').value = Config.delayMin;
            $('cfg-delayMax').value = Config.delayMax;
            $('cfg-scrollStep').value = Config.scrollStep;
            $('cfg-idleRounds').value = Config.idleRounds;
            $('cfg-shortcutsEnabled').checked = !!Config.shortcutsEnabled;
            this.el.modalBg.classList.add('open');
            this.modalOpen = true;
        },

        closeModal() {
            this.el.modalBg.classList.remove('open');
            this.modalOpen = false;
        },

        saveModal() {
            const $ = (id) => this.root.getElementById(id);
            const maxExpand = parseInt($('cfg-maxExpand').value, 10);
            const minLikes = parseInt($('cfg-minLikes').value, 10);
            const delayMin = parseInt($('cfg-delayMin').value, 10);
            const delayMax = parseInt($('cfg-delayMax').value, 10);
            const scrollStep = parseInt($('cfg-scrollStep').value, 10);
            const idleRounds = parseInt($('cfg-idleRounds').value, 10);

            if (isNaN(maxExpand) || maxExpand < 1) return this.toast('最大展开次数必须 ≥ 1', 'error');
            if (isNaN(delayMin) || isNaN(delayMax) || delayMin < 200 || delayMax < delayMin) {
                return this.toast('延迟设置无效（要求 最小延迟 ≥ 200 且 最大 ≥ 最小）', 'error');
            }
            if (isNaN(scrollStep) || scrollStep < 200) return this.toast('滚动步长必须 ≥ 200', 'error');

            Config.autoScroll = $('cfg-autoScroll').checked;
            Config.autoExpand = $('cfg-autoExpand').checked;
            Config.includePostBody = $('cfg-includePostBody').checked;
            Config.alwaysKeepAuthor = $('cfg-alwaysKeepAuthor').checked;
            Config.maxExpand = maxExpand;
            Config.minLikes = isNaN(minLikes) || minLikes < 0 ? 0 : minLikes;
            Config.delayMin = delayMin;
            Config.delayMax = delayMax;
            Config.scrollStep = scrollStep;
            Config.idleRounds = isNaN(idleRounds) || idleRounds < 2 ? 6 : idleRounds;
            Config.shortcutsEnabled = $('cfg-shortcutsEnabled').checked;

            this.toast('设置已保存并生效', 'success');
            this.closeModal();
        },

        diagnose() {
            const root = DOM.getNoteRoot() || document;
            const checks = {
                noteRoot: DOM.getNoteRoot() ? 1 : 0,
                postTitle: DOM.q(SEL.postTitle, root) ? 1 : 0,
                postDesc: DOM.q(SEL.postDesc, root) ? 1 : 0,
                postAuthor: (Store.refreshMeta().author !== '未知作者') ? 1 : 0,
                postLikes: DOM.q(SEL.postLikes, root) ? 1 : 0,
                commentsContainer: DOM.q(SEL.commentsContainer, root) ? 1 : 0,
                parentComment: DOM.qAll(SEL.parentComment, root).length,
                showMoreBtns: DOM.qAll(SEL.showMore, root).length,
                scroller: Engine.findScroller()?.className || Engine.findScroller()?.id || 'document'
            };
            console.table(checks);
            const missing = Object.entries(checks)
                .filter(([k, v]) => k !== 'showMoreBtns' && k !== 'scroller' && v === 0)
                .map(([k]) => k);
            const msg = missing.length
                ? `自检告警：未命中 ${missing.join('、')}（详见 Console）`
                : `自检全部通过！一级评论 ${checks.parentComment} 条，滚动容器：${checks.scroller}`;
            this.refresh(msg);
            this.toast(msg, missing.length ? 'error' : 'success', 4000);
        }
    };

    // ============================================================
    // 8. SPA 路由 & 笔记切换监听（切帖自动清空旧缓存，杜绝数据串台）
    // ============================================================
    const Router = {
        lastNoteKey: '',

        currentNoteKey() {
            const nid = extractNoteId(location.href);
            if (nid) return nid;
            const root = DOM.getNoteRoot();
            if (!root) return '';
            const t = (DOM.q(SEL.postTitle, root)?.textContent || '').trim();
            const d = (DOM.q(SEL.postDesc, root)?.textContent || '').trim().slice(0, 30);
            return (t || d) ? hashId(t + '|' + d) : '';
        },

        sync() {
            const root = DOM.getNoteRoot();
            const hasCommentsOrBody = !!(root && (DOM.q(SEL.commentsContainer, root) || DOM.q(SEL.postDesc, root)));
            if (!hasCommentsOrBody) {
                if (Engine.running) Engine.stop();
                UI.hide();
                return;
            }

            const key = this.currentNoteKey();
            if (key && key !== this.lastNoteKey) {
                if (Engine.running) Engine.stop();
                this.lastNoteKey = key;
                Store.reset(key);
            }

            UI.show();
            const added = Store.collect();
            if (added || !UI.el.notePreview?.textContent.includes(Store.meta?.title || '')) {
                UI.refresh();
            }
        },

        init() {
            const wrapHistory = (fnName) => {
                const orig = history[fnName];
                history[fnName] = function (...args) {
                    const ret = orig.apply(this, args);
                    setTimeout(() => Router.sync(), 250);
                    return ret;
                };
            };
            wrapHistory('pushState');
            wrapHistory('replaceState');
            window.addEventListener('popstate', () => setTimeout(() => this.sync(), 250));

            let throttleTimer = null;
            const observer = new MutationObserver(() => {
                if (throttleTimer) return;
                throttleTimer = setTimeout(() => {
                    throttleTimer = null;
                    this.sync();
                }, 350);
            });
            observer.observe(document.body, { childList: true, subtree: true });

            this.sync();
        }
    };

    // ============================================================
    // 9. 快捷键系统
    // ============================================================
    document.addEventListener('keydown', (e) => {
        if (!Config.shortcutsEnabled) return;
        const tag = (e.target?.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return;

        if (e.key === 'Escape') {
            if (UI.modalOpen) UI.closeModal();
            else if (Engine.running) Engine.stop();
            return;
        }
        if (!e.altKey || !DOM.getNoteRoot()) return;

        switch (e.key.toLowerCase()) {
            case 'r': e.preventDefault(); UI.toggleCollect(); break;
            case 'm': e.preventDefault(); UI.doExport('md'); break;
            case 'j': e.preventDefault(); UI.doExport('json'); break;
            case 'c': e.preventDefault(); UI.doCopyMd(); break;
            case 's': e.preventDefault(); UI.openModal(); break;
        }
    });

    // 暴露只读调试句柄（方便控制台调试与自动化验收）
    window.__XHS_COLLECTOR_PRO__ = { Config, SEL, DOM, Parser, Store, Engine, Exporter, UI, Router };

    // 启动
    UI.mount();
    Router.init();
    console.log('[XHS Collector Pro] v2.0.0 initialized');
})();
