# oppi-windows

Oppi 的日常工具改造版，适配 **原生 Windows + Git Bash** 下的 [Pi](https://github.com/can1357/pi) 和 [omp (oh-my-pi)](https://github.com/can1357/oh-my-pi)。

改造源自 Hugging Face 的 [Oppi](https://github.com/huggingface/oppi)（基于 15 万+ 条 Harness Leaderboard 轨迹调优），保留 4 项工具层升级：

1. **bash**：默认 300s 超时；长输出保留前 1/3 + 后 2/3，并附完整日志路径与 `grep`/`sed` 检索提示；折叠 `\r` 进度条。
2. **edit**：替换后返回带行号的 diff（`- old` / `+ new`），而不是一句成功消息。
3. **read**：图片结果带文件路径前缀，并行读多图不会张冠李戴。
4. **参数别名容错**：接受 `cmd` / `command`、`file_path` 等跨框架别名，缺参时列出完整参数表。

本仓库**不覆盖系统提示词**，Skills / AGENTS.md / MCP / 规则全部保留。

> 两个宿主的工具扩展 API 不兼容，因此分两个入口：
> - `pi/oppi.ts` —— 用 `@earendil-works/pi-coding-agent` 的 `create*ToolDefinition` 工厂包装原生工具。
> - `omp/oppi.ts` —— 用 `@oh-my-pi/pi-coding-agent`，通过覆盖同名内建工具 + `ctx.invokeTool` 调原生实现后加工结果。

## 安装（git 方式）

### Pi

```bash
pi install https://github.com/lzy1377/oppi-windows
```

验证：

```bash
pi list                       # 应列出 oppi-windows
```

新开 Pi 会话即全局生效（写入 `~/.pi/agent/settings.json`）。`/reload` 可热重载。若要装到项目本地，加 `-l`（写入 `.pi/settings.json`，需项目信任）。

卸载：

```bash
pi remove https://github.com/lzy1377/oppi-windows
```

### omp (oh-my-pi)

方式 A —— 直接按 git URL 安装（pin 快照，无自动更新）：

```bash
omp install https://github.com/lzy1377/oppi-windows
```

方式 B —— 作为 marketplace（可用 `omp plugin upgrade` 更新）：

```bash
omp plugin marketplace add lzy1377/oppi-windows
omp plugin install oppi-windows@oppi-windows
omp config set marketplace.autoUpdate auto   # 可选：自动更新
```

验证：在目标目录跑 `omp render-system`，系统提示词的工具清单里应出现 oppi 的描述；或新开会话实际调用工具观察返回格式。工具/扩展改动需**重启 omp** 才生效（`/reload-plugins` 只刷新 skills 与命令）。

卸载：

```bash
omp plugin uninstall oppi-windows
```

## Windows 适配要点

- Git Bash 解析顺序与 Pi 一致：`settings.json#shellPath` → `%ProgramFiles%\Git\bin\bash.exe` → PATH。
- 完整日志目录用 `os.tmpdir()/oppi-output`（避免 `/tmp` 被解析到 `C:\tmp`）。
- 超时/中止用 `taskkill /PID <pid> /T /F` 结束整棵进程树（Windows 无进程组信号）；因此超时会连带结束同一条命令里用 `&` 起的后台服务，后台服务请用单独命令启动。
- 完整日志提示路径转正斜杠并加单引号，Git Bash 下 `grep -n PATTERN 'C:/...'` 与 `sed -n 'START,ENDp' 'C:/...'` 可直接使用。

## 目录结构

```
oppi-windows/
├── package.json              # 同时声明 pi.extensions 与 omp.extensions（omp 优先读 omp）
├── pi/oppi.ts                # Pi 版扩展
├── omp/oppi.ts               # omp 版扩展
├── .omp-plugin/marketplace.json
└── README.md
```

## License

MIT
