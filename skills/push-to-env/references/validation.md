# 合并校验

本说明供执行合并的 agent 选择最小必要校验。脚本检查文件语法和 Vue 编译，不替代项目编译。

## 快速检查

在合并已解决、修复已暂存后执行：

```text
node <skill目录>/scripts/check-merge.cjs --repo <临时worktree> --base <合并前目标SHA> --dependency-root <依赖所在仓库>
```

- 脚本不修改文件、不联网、不提交、不推送。
- `--base` 必须使用该轮合并前目标 SHA，不能使用功能分支或 merge-base。
- 默认从 worktree 加载已安装依赖。`--dependency-root` 允许从原仓库加载解析器。
- 检查全部新增或修改文件，包含自动合并结果。删除文件和未变化文件不解析。
- 检查未解决索引、冲突标记、Git diff 空白告警、严格 JSON、JS/TS 语法和重复绑定。
- JS/TS 使用项目已有 `@babel/parser`。Vue 使用 `@vue/compiler-sfc` 编译 script 和 template。
- 只读解析器依赖可单独复用。实际构建复用依赖前，必须比较 package.json、锁文件和安装方式是否匹配。
- 不通过正则去重 import。解析器不证明 Nest imports、路由等业务注册唯一性，需检查本次相关差异。
- TypeScript 的类型和值可以同名。解析器不判断所有 import 与本地声明的语义冲突，由后端项目编译覆盖；前端若相关合并涉及类型冲突，增加受影响范围的类型诊断。

退出码：`0` 为脚本覆盖项通过；`1` 为发现错误；`2` 为校验不完整或执行失败。JSON 输出包含覆盖范围和空白告警。空白告警需审查，不默认格式化全文件。

缺少解析器、外置 Vue script 或模板预处理器时记录为不完整。可用一次项目编译覆盖该缺口，不反复尝试安装解析器。没有检查的文件类型列入输出，按影响选择对应工具。

## 一次编译

先读取合并结果中的 package.json、锁文件和构建配置，确认命令存在。使用锁文件对应的包管理器，不使用会临时联网安装的 npx。

前端按环境执行一个现有脚本。例如 `npm run build:stage`。检查脚本实际内容，避免附带上传、发布或数据操作。不要再额外运行全量类型检查和测试。

后端为 TypeScript 且存在 `tsconfig.build.json` 时，使用本地编译器：

```text
node <worktree>/node_modules/typescript/bin/tsc --noEmit -p tsconfig.build.json --incremental --tsBuildInfoFile <本次临时目录>/backend.tsbuildinfo
```

在该 worktree 下执行，避免输出污染原工作区。不支持 incremental 的项目使用等价只读编译参数。不要传入零散源码文件绕开项目配置。

临时 worktree 缺少 node_modules 时，只有依赖清单、锁文件和包管理器布局一致，才可建立本次专用目录链接来复用原仓库依赖。记录链接归属；删除时只移除链接，不递归删除目标。若 Vite、插件或 pnpm 的路径解析导致复用不可靠，停止并说明，不回到用户脏工作区构建。

每端默认 180 秒；用执行工具或受控子进程计时。超时终止本次启动的进程及其子进程，保留日志，不能把后台仍在运行当成完成。不因此自动扩展到全量测试或反复重跑。

只分析本次相关失败。若怀疑目标分支原有错误，先依据差异和日志判断；仅在确有必要时对目标做一次最小复现，不默认对来源和目标各做完整构建。

## 脚本回归验证

维护脚本时可运行隔离测试。仅创建临时本地仓库，不访问业务远端。

```text
node --test <skill目录>/scripts/check-merge.test.cjs
```

通过环境变量 `PUSH_TO_ENV_TEST_DEPENDENCY_ROOT` 指定已有 Babel 和 Vue 编译器的项目目录。未提供时，依赖解析器的案例会显式跳过。
