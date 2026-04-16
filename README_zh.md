# OpenClaw 的 Token Saver

[English](./README.md) | [中文](./README_zh.md)

OpenClaw 本身已经有不错的缓存和压缩能力，但一旦 `exec`、`read`、`web_fetch` 连续吐出大段原始输出，context 还是会被很快吃掉。Token Saver 把两层能力接在一起：一层是 RTK 驱动的 `exec` 重写，用来先压缩吵闹的 shell 读取；另一层是 OpenClaw 原生的 artifact spill 和 prompt-time recall，用来接住仍然过大的结果。公开版现在就是这两个层次一起工作，既保留 RTK，又把后续追溯做得可审计、可控、可恢复。

## 🚀 一行安装

```bash
openclaw plugins install --dangerously-force-unsafe-install token-saver --marketplace https://github.com/sypsyp97/openclaw-token-saver
```

这个仓库本身就是一个远程 OpenClaw marketplace，所以直接给 GitHub URL 就够了。这里需要带上危险安装参数，因为插件会调用外部 `rtk` 二进制来做 `exec` 重写。

## 📦 公开版范围

这个公开版同时包含 RTK 辅助的 `exec` rewrite、artifact spill 和 prompt recall。

- 已经把 RTK-aware `exec` rewrite 写进公开插件代码里
- 默认后端是 `rtk-then-head`，所以只读型 `exec` 会先试 RTK，再回退到保守的 `head` 截断
- RTK 依然作为宿主机上的独立二进制安装，这样插件本身更小，集成关系也更清楚

## 🤖 把这个 GitHub 交给你的 OpenClaw

把下面这段直接贴给你的 OpenClaw，让它替你安装：

```text
Install the token-saver plugin from https://github.com/sypsyp97/openclaw-token-saver using:
openclaw plugins install --dangerously-force-unsafe-install token-saver --marketplace https://github.com/sypsyp97/openclaw-token-saver
Then verify it with `openclaw plugins inspect token-saver`.
```

## ✨ 它具体做什么

### 1. 先用 RTK 重写吵闹的 exec 读取

- 默认后端是 `rtk-then-head`
- 优先处理明显只读的 `exec` 命令
- 如果 RTK 可用，就先尝试 `rtk rewrite <command>`
- 如果 RTK 不可用或者重写失败，就回退到保守的 `head` 截断

### 2. 把超大的工具结果 spill 到本地 artifacts

- 目标工具是 `exec`、`read`、`web_fetch`
- 小结果保持 inline
- 大结果落盘成 JSON artifact
- 同时维护一个可搜索的 `index.jsonl`
- 统计节省量写进 `stats.json`

### 3. 让 transcript 继续可读

它不会再直接塞一大段 head/tail 原文，而是写一个结构化 preview，里面会包含：

- artifact 路径
- summary 文本
- 关键行
- 如果默认补了 `read` / `web_fetch` 上限，也会明确标记 partial-result 警告

### 4. 只在下一轮真正需要时再 recall

当后续问题明确在问“错误是什么”“输出给我看”“打开那段文件内容”这种请求时，插件会去同 session 的 artifact metadata 里找相关结果，然后只注入有用的 summary 和路径。

## 🛠️ 安装方式

### 远程 GitHub marketplace

```bash
openclaw plugins install --dangerously-force-unsafe-install token-saver --marketplace https://github.com/sypsyp97/openclaw-token-saver
```

### 本地 checkout

```bash
git clone https://github.com/sypsyp97/openclaw-token-saver.git
cd openclaw-token-saver
openclaw plugins install --dangerously-force-unsafe-install .
```

### RTK 前置依赖

如果你想让默认的 RTK rewrite 路径生效，先在宿主机装好 RTK：

```bash
brew install rtk
# 或者: cargo install --git https://github.com/rtk-ai/rtk
```

## ⚙️ 推荐配置

```json5
{
  plugins: {
    entries: {
      "token-saver": {
        enabled: true,
        config: {
          enabled: true,
          defaultWebFetchChars: 12000,
          execRewriteBackend: "rtk-then-head",
          execRewriteScope: "readOnly",
          execRewriteRtkBinary: "rtk",
          execRewriteRtkTimeoutMs: 2000,
          readOnlyExecMaxLines: 200,
          maxInlineChars: 12000,
          previewHeadChars: 1600,
          previewTailChars: 600,
          enablePromptRecall: true,
          recallLimit: 3,
          recallMinScore: 4,
          maxStoredArtifacts: 200,
          summaryLineBudget: 8,
          maxRecallChars: 5000
        }
      }
    }
  }
}
```

### 可选的保守 read 默认值

如果你想让插件自动给裸 `read` 调用补上上限，可以显式打开这个选项：

```json5
{
  plugins: {
    entries: {
      "token-saver": {
        config: {
          autoLimitReadByDefault: true,
          defaultReadLimit: 400
        }
      }
    }
  }
}
```

更稳妥的默认仍然是把 `autoLimitReadByDefault` 留在关闭状态，然后依赖 artifact spill 和后续显式读取。

## 🗂️ 插件会管理哪些文件

在插件根目录下的 `artifactDir` 里，Token Saver 会管理这些文件：

- 每个超大工具结果对应一个 JSON payload
- `index.jsonl`，用于搜索 artifact metadata
- `stats.json`，用于记录节省统计

## 🧠 为什么这样设计

即使把 RTK 带进公开版，这个插件依然刻意保持边界清晰。

- 它不会绕过 OpenClaw 的 context engine
- 它不会把 partial result 伪装成完整结果
- 它不会在超过上限的地方静默编造缺失内容
- 它把 RTK 维持成显式的外部二进制，而不是埋成一个看不见的私有 rewrite 层
- 它不会在没有明确请求时自动把大块原文重新灌回 prompt

这样行为才清楚，排查才容易，撤掉也简单。

## 🔧 本地开发

```bash
npm install
npm test
```

测试脚本会跑这些检查：

- `node --check index.js`
- JSON manifest 基础校验
- `openclaw plugins marketplace list` smoke test
- 临时 home 下的 install + inspect smoke test
- 带 `--dangerously-force-unsafe-install` 的安装验证

## 📁 仓库结构

```text
.
├── index.js
├── marketplace.json
├── openclaw.plugin.json
├── package.json
├── README.md
├── README_zh.md
└── scripts/test.sh
```

## 🙏 Credits

- RTK 集成和 command rewrite 这条路，直接建立在 [RTK](https://github.com/rtk-ai/rtk) 之上，它来自 `rtk-ai` 团队
- Token Saver 补上的，是 OpenClaw 这一侧的 artifact spill、transcript slimming、persisted summary 和 prompt-time recall
- 以后只要描述或再打包这个公开版，RTK 的 credit 都应该保留

## 📄 License

MIT
