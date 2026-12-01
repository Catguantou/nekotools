# AGENTS.md（插件目录）

本项目的主要规范在：`C:\Users\Admin\Documents\deepseek-harness\default-workspace\AGENTS.md`
领域知识与已知缺陷在：`C:\Users\Admin\Documents\deepseek-harness\default-workspace\.dsh\skills\nekotools-dev\`

如果当前会话的工作目录是这里而没有加载到上面的文件，请先读它们再动手。

## 提交前必查（硬，2026-11-30 23:37 她亲口要求的）

1. 代码、注释、提交题目、文件名里都不许出现她的真名，要指代就写「用户」。这条是 2026-11-30 夜里出事之后立的：注释里写了名字，推上 GitHub 才发现，只能强推覆盖。
2. 每次 push 之前先把要推的东西翻一遍：`git log --oneline -3` 加上 `git grep` 一次，确认名字、路径、私事没混进去。没翻就推，等于把她的东西交出去。
3. 覆盖别人的工作区之前必须先 `git diff` 看一眼。2026-11-30 夜里直接覆盖，把她 master 上更新的 hooks.js 压回了旧版，削掉九十二行，靠 git checkout 才救回来。
