// Morz 官方插件：摘出为新文档（B-254）。
// 选区 → 浮动卡确认标题 → 在源文档同目录创建新文档（标题 + 选区内容）
// → 原文选区替换为链接 → 打开新文档。
//
// 失败回滚约定（跨文件没有编辑器 undo，靠操作顺序保证不丢内容）：
//   1. 先创建新文件（内容落盘成功才继续）；
//   2. 再替换原文选区；替换失败 → 新文件移入回收站（不可用则永久删除），
//      原文保持不动并报错。
// 注意：跨文件不可用编辑器 undo——替换原文是一步 dispatch（Ctrl+Z 可回），
// 但"删除新文件 + 撤销替换"无法合成一步，所以失败时保留原文、提示手动处理。
module.exports = {
  async activate(ctx) {
    const SET_KEY = "linkFormat";
    // 新宿主按界面语言取插件自带译文；旧宿主没有 ctx.i18n 时维持中文
    const t = (key, en, zh) => ctx.i18n?.t(key, { en, zh }) ?? zh;

    // ---------- 设置 ----------
    ctx.settings.defineSchema([
      {
        key: SET_KEY,
        label: t("extract.linkFormat", "Link format", "插入的链接格式"),
        type: "select",
        options: [
          ["wikilink", t("extract.linkWikilink", "Wikilink [[name]]", "双链 [[名称]]")],
          ["markdown", t("extract.linkMarkdown", "Markdown relative link", "Markdown 相对链接")],
        ],
      },
      {
        key: "openAfter",
        label: t("extract.openAfter", "Open the new note after extracting", "摘出后打开新文档"),
        type: "boolean",
      },
    ]);

    const settings = await ctx.settings.get();
    ctx.settings.onChange(async () => { Object.assign(settings, await ctx.settings.get()); });

    // ---------- 工具 ----------
    const sanitizeName = raw =>
      raw.replace(/[\\/:*?"<>|#^\[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);

    const dirnameOf = path => {
      const at = path.lastIndexOf("/");
      return at > 0 ? path.slice(0, at) : "";
    };

    /** a 到 b 的 POSIX 相对路径（同目录返回裸文件名）。 */
    const relativePath = (from, to) => {
      const a = from.split("/").filter(Boolean);
      const b = to.split("/").filter(Boolean);
      let i = 0;
      while (i < a.length - 1 && i < b.length - 1 && a[i] === b[i]) i++;
      const up = a.length - 1 - i;
      return [...Array(up).fill(".."), ...b.slice(i)].join("/") || to;
    };

    /** 目录内不重名的路径：name.md、name-2.md、name-3.md… */
    const uniquePath = async (dir, name) => {
      const base = `${dir ? dir + "/" : ""}${name}.md`;
      if (!(await ctx.vault.exists(base))) return base;
      for (let n = 2; ; n++) {
        const candidate = `${dir ? dir + "/" : ""}${name}-${n}.md`;
        if (!(await ctx.vault.exists(candidate))) return candidate;
      }
    };

    const linkFor = (targetPath, title, sourcePath) => {
      const name = targetPath.replace(/\.md$/i, "").split("/").pop() ?? targetPath;
      if ((settings[SET_KEY] ?? "wikilink") === "markdown") {
        const rel = relativePath(dirnameOf(sourcePath), targetPath.replace(/\.md$/i, ""));
        return `[${title}](${encodeURI(rel)})`;
      }
      return `[[${name}]]`;
    };

    // 从选区猜默认标题：首个非空行，剥掉标题记号与行内记号
    const guessTitle = text => {
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        return t.replace(/^#{1,6}\s*/, "").replace(/[*_`~]/g, "");
      }
      return t("extract.action", "Extract", "摘出");
    };

    let floating = null;
    let cardApi = null;
    const closeCard = () => { cardApi?.destroy(); cardApi = null; floating = null; };

    // ---------- 主流程 ----------
    const extract = async () => {
      const sourcePath = ctx.active.path();
      const selection = ctx.active.selection();
      if (!sourcePath || selection.empty || !selection.text.trim()) {
        ctx.ui.notice(t("extract.selectFirst", "Select the text to extract first", "先选中要摘出的内容"), { kind: "info" });
        return;
      }
      closeCard();
      const suggested = sanitizeName(guessTitle(selection.text)) || t("extract.action", "Extract", "摘出");
      const run = async (input, setLoading) => {
        const title = sanitizeName(input.value) || suggested;
        setLoading(true);
        const dir = dirnameOf(sourcePath);
        const target = await uniquePath(dir, title);
        const content = `# ${title}\n\n${selection.text.trim()}\n`;
        // 1) 先落盘新文件
        try {
          await ctx.vault.create(target, content);
        } catch (error) {
          ctx.ui.notice(t("extract.createFailed", "Could not create the note: {error}", "创建新文档失败：{error}")
            .replace("{error}", String(error?.message ?? error)), { kind: "error" });
          setLoading(false);
          return;
        }
        // 2) 替换原文选区为链接；失败则回滚新文件
        const link = linkFor(target, title, sourcePath);
        try {
          ctx.active.replaceRange(selection.from, selection.to, link);
        } catch (error) {
          try { await (ctx.vault.trash?.(target) ?? ctx.vault.remove(target)); } catch { /* 保留文件让用户手动处理 */ }
          ctx.ui.notice(t("extract.replaceFailed", "Could not replace the source text; the new note was rolled back: {error}", "替换原文失败，已回滚新文档：{error}")
            .replace("{error}", String(error?.message ?? error)), { kind: "error" });
          setLoading(false);
          return;
        }
        ctx.ui.notice(t("extract.done", "Extracted to {path}", "已摘出到 {path}").replace("{path}", target), { kind: "success" });
        if (settings.openAfter ?? true) ctx.openFile(target, { newTab: true });
        closeCard();
      };

      floating = ctx.ui.floating({
        id: "extract-note-card",
        title: t("extract.title", "Extract to new note", "摘出为新文档"),
        defaultVisible: true,
        render() {
          const input = document.createElement("input");
          input.type = "text";
          input.value = suggested;
          input.placeholder = t("extract.placeholder", "New note title", "新文档标题");
          input.className = "text-input";
          const create = document.createElement("button");
          create.type = "button";
          create.textContent = t("extract.action", "Extract", "摘出");
          create.className = "button-primary";
          const cancel = document.createElement("button");
          cancel.type = "button";
          cancel.textContent = t("ui.cancel", "Cancel", "取消");
          const row = document.createElement("div");
          row.style.cssText = "display:flex;gap:6px;justify-content:flex-end";
          row.append(cancel, create);
          const wrap = document.createElement("div");
          wrap.style.cssText = "display:flex;flex-direction:column;gap:8px;min-width:220px";
          wrap.append(input, row);

          const setLoading = on => {
            create.disabled = on;
            create.textContent = on ? t("extract.working", "Working…", "处理中…") : t("extract.action", "Extract", "摘出");
          };
          create.addEventListener("click", () => void run(input, setLoading));
          cancel.addEventListener("click", () => closeCard());
          input.addEventListener("keydown", event => {
            if (event.key === "Enter") { event.preventDefault(); void run(input, setLoading); }
            if (event.key === "Escape") closeCard();
          });
          setTimeout(() => { input.focus(); input.select(); }, 30);
          return wrap;
        },
      });
      cardApi = floating;
    };

    // ---------- 入口 ----------
    ctx.ui.command({
      id: "extract",
      name: t("extract.command", "Extract selection to new note", "摘出选中内容为新文档"),
      run: () => void extract(),
    });
    ctx.ui.menu({
      label: t("extract.menu", "Extract to new note…", "摘出为新文档…"),
      when: "editor-selection",
      run: () => void extract(),
    });

    ctx.lifecycle.onUnload(() => closeCard());
  },
};
