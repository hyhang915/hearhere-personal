# 听力随身练个人版

在自己电脑上运行的单账号 Web 工作台。微信扫码登录，查看班级活动任务、题目和解析，单项或批量执行，查看答题、订正与精听进度。

这是非官方项目，默认只监听 `127.0.0.1:8766`。没有管理后台、学生管理或多用户统计。同一个服务里的不同浏览器共享当前账号和任务队列。需要多人独立使用时，应分别运行独立副本。

## 功能

- 微信二维码登录、刷新、退出；重启后恢复本机登录状态。
- 活动类型班级任务列表，以及题目、答案、解析、精听和音频预览。
- 单项、批量执行和进度显示；可以停止后续步骤。
- **直接提交**：准备并核对答案后提交，不额外等待音频时长。
- **等待音频时长后提交**：答题等待整卷时长，精听按每题音频时长计时。计时本身不会播放音频。
- 精听提交前和同批任务之间缓冲 5 秒。
- 已完成步骤跳过；精听结果回查；符合条件时由用户确认后单独重试精听。
- 导入自己的答案 JSON，或下载当前任务的答案模板。

执行会写入当前账号的正式学习记录，开始前会显示任务和执行模式。超时或结果不明时不会自动重复提交。

## 首次安装

需要 Node.js 22.9+、Python 3.10+、Go 1.23+。Web 服务没有第三方 npm 运行依赖；Python 只依赖 `requests`；Go helper 使用标准库。

```sh
git clone https://github.com/hyhang915/hearhere-personal.git
cd hearhere-personal
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
sh tools/yyb_login_helper/build.sh
cp .env.example .env
```

将 `.env` 中的 Python 路径启用：

```dotenv
PORT=8766
HEARHERE_PYTHON=.venv/bin/python
```

Windows 下可使用 `py -3 -m venv .venv`、`.venv\Scripts\python.exe -m pip install -r requirements.txt`；在 `tools/yyb_login_helper` 目录执行 `go build -trimpath -o yyb_login_helper.exe ./cmd/yyb_login_helper`。`.env` 中设置 `HEARHERE_PYTHON=.venv/Scripts/python.exe`。

### 配置协议参数

**公开仓库不包含解密参数、签名参数、微信登录态或教材资源。克隆后可以打开界面，但需要完成私有配置才能扫码和处理任务。**

若你已持有配套版本的小程序 `appservice.app.js` 和原扫码模块 `vocabgo_qr_login.py`，可以执行：

```sh
npm run configure -- /path/to/appservice.app.js /path/to/vocabgo_qr_login.py
```

该命令只读取指定文件，提取必要的三个参数并创建 `.private/config.json`，不会复制整个小程序、扫码项目或账号数据。源文件版本不匹配会报错，已有配置不会覆盖。

也可以根据 `config.example.json` 自行创建 `.private/config.json`：

| 字段 | 格式与用途 |
| --- | --- |
| `activityKey` | Base64 编码的 16 字节活动资源解密参数 |
| `signingKey` | Base64 编码的 32 字节作答签名参数 |
| `qrAccessKey` | 配套 PC-SDK 扫码通道的签名参数 |

这些参数需要自行从匹配版本的资料中取得。仓库不提供参数下载或自动获取来源；示例占位符不能用于登录。不要把 `.private/config.json` 放入公开仓库。

### 启动

```sh
npm start
```

打开 `http://127.0.0.1:8766`，点击“生成二维码”，使用自己的微信确认登录。扫码组件通过网络协议换取登录码，不向电脑微信进程注入代码。

已有其他版本运行在 8765 时，可同时运行此个人版。请使用此项目自己的目录和 `.private` 数据，不要指向其他版本的数据目录。

## 使用

1. 登录后查看班级活动任务，点击“查看题目”预览。
2. 选择单项或多个未完成任务。
3. 选择直接提交或等待音频时长模式，确认任务后开始。
4. 在进度区查看步骤、倒计时和执行记录。关闭网页不停止任务；停止服务会中断后续步骤。

答案导入格式：

```json
{
  "taskId": 123,
  "answers": [
    { "qNo": 1, "answer": "A" },
    { "qNo": 2, "answer": "C" }
  ]
}
```

`taskId` 必须匹配当前任务，每题都必须提供且不能重复。也支持每题用零起始 `key` 或实际 `choiceId`；三种写法每题只能选一种。

## 数据与限制

- `.private/` 保存配置、扫码临时状态、当前登录态和提交核对记录，默认被 Git 忽略；文件以私有权限创建。
- 退出登录会删除当前 token 并清空内存中的队列展示、答案导入和试卷缓存；历史核对记录保留，防止重复提交。
- 不支持管理后台；`/admin` 和 `/api/admin/*` 返回 404。
- 只支持当前账号活动列表中 `resourceType=8` 的班级任务。其他教材类型不在此版本范围内。
- 任务开始/截止时间、归属和提交状态仍会核对。直接模式不保证服务端接受，也不绕过任务截止时间。
- 精听接口可能返回成功响应，但未增加完成次数。此时界面显示未确认完成，保留记录，不会盲目重发。手动重试也不保证成功。
- 第三方扫码与任务协议可能变化。协议参数不匹配、微信授权失效、网络错误都可能导致失败。
- 个人版按本机单用户场景设计，没有公网部署的访问控制。不要把服务直接暴露到公网。

## 验证

```sh
npm test
.venv/bin/python -B -m unittest discover -s tools -p 'test_*.py'
cd tools/yyb_login_helper
go test ./...
```

测试使用模拟账号、任务和网络响应，不需要真实登录，也不提交真实作业。GitHub Actions 执行这三组测试并构建扫码 helper。

## 许可证与来源

GPL-3.0-only，详见 `LICENSE`。源码按现状提供，不附带担保。

扫码模块和 Go helper 源于 Easy_Cidaren 工作区中的扩展；本项目裁剪为个人版所需的调用路径。详细来源与修改记录见 `THIRD_PARTY_NOTICES.md`。项目不包含上游小程序包、教材音频或个人学习数据。
