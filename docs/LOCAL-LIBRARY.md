# Local library

## Try a question

1. Start the web UI and open **Local library** in the sidebar. Import the synthetic sample, or use **Add** to preview sources. Select a folder and choose **Build library**. You can close the dialog while the local server runs. **View** lists existing sources and their refresh, summary, disable and removal controls.
2. Enable **Library** in the regular composer, optionally choose a source, and ask a question. For the sample try `/kb 星港项目有哪些待办？`. Follow-ups can reuse the preceding library question within the same scope. Click a citation to open its excerpt. Turn off library mode to send a regular message with attachments.
3. Ask for a Word brief or Excel tracker, or use the library tools menu. Downloads expire after 15 minutes or when the underlying data changes. Use **Search again** for a fresh download. The report rules recognize Chinese metric labels and explicit business dates. For example, a file headed “Orchid 核心数据日报” with “统计日期：2026-01-02” and “当日新增用户数 7” can answer “2026-01-02 Orchid 新增用户数”. Missing dates stay blank.
4. Open the tools menu to review summaries, combine selected summaries into topics, inspect mail discussions, manage aliases and set refresh or weekly/monthly report schedules. Schedules run while the local service is active. Online refresh is opt-in. A missed refresh runs once on restart.

## What is read and stored

- Select trusted folders only. Document scans include subdirectories and skip email. Mail discovery previews local candidate folders before indexing. Select individual EML folders or supported local client stores. Coremail logical names require compatible, accessible folder metadata. An optional separately installed, trusted reader can be registered using scripts/configure-coremail-reader.py. No reader code, accounts or mail are bundled.
- The Python worker indexes text, HTML, CSV, SQL, Office files, PDFs and supported mail attachments. It uses SQLite FTS5, stores source coordinates and skips unreadable data. Large mail batches use local staging. There is no OCR. Scans have file-size and count limits. Verify partial results against the original documents.
- Public web downloads require a direct HTTPS URL. Browser mode can reach internal or authenticated sites and uses a dedicated profile per origin. It requires Edge or Chrome and captures visible text with bounded scrolling. Use only trusted links. Never paste secrets into a URL. Use **Clear session** to remove the site's local login profile.
- The application data directory is selected by SPARKACEHARNESS_HOME. Its knowledge directory contains plaintext indexes, derived notes, schedules and reports. Browser profiles live in knowledge-browser. Library messages are saved in a separate file in each local conversation, including the answer, which may contain sensitive content. Disabling or removing a source does not erase past answers, saved reports or downloaded files. Delete those separately. Removing a conversation removes its library history.
- Regular chat does not receive library turns. A local model can answer locally. For a custom provider, inspect the destination and select excerpts before confirming each question. The question and selected excerpt bodies are sent to that provider, which may retain them. The library does not automatically apply the separate Text Redaction workspace. Plain HTTP is unencrypted. Model summaries and topics have their own review step. Source text is untrusted and citations do not guarantee accuracy.
- An optional local agent conversation binds a single enabled source to read-only knowledge tools. It requires an on-device model and uses confirmation mode. The standalone stdio server packages/knowledge/mcp_server.py accepts --home and --source for scoped read-only lookups.

## Development and checks

The normal web launcher prepares the managed Python runtime. For a standalone development environment use Python 3.13 with SQLite FTS5, install the pinned packages in an isolated environment and set ACE_KB_PYTHON to its absolute interpreter path. Tests use temporary fixtures and loopback model stand-ins.

~~~sh
python -m pip install --require-hashes -r resources/python/requirements.lock
pnpm test
pnpm --filter @sparkaceharness/web run check
node scripts/smoke-knowledge.mjs
node scripts/smoke-learning.mjs
python scripts/smoke-mail.py
python scripts/smoke-large-mail.py
python scripts/smoke-mcp.py
python scripts/smoke-note-inputs.py
~~~

The two server smoke tests also require the pinned uv binary from pnpm runtime:fetch:uv.

## 中文速览

在左侧「本地知识库」添加可信文件夹、邮件目录或网页，勾选后点击「生成知识库」。勾选只影响构建，提问默认检索全部已启用来源。输入框开关可以限定单个来源，回答下方可展开原文。右上角菜单提供逐篇总结、主题、邮件讨论、定时更新和定时报告。定时任务需要保持本地服务运行。在线更新需单独勾选。

索引、摘要、浏览器登录状态和问答记录保存在本机。停用来源不会删除历史回答。使用外部模型前请检查发送范围，知识库不会自动套用独立的文本脱敏功能。普通聊天与知识库记录分开保存。下载文件和已生成报告请单独管理。
