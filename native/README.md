# probe — macOS 空间音频试听 ＋ AirPods 头部姿态探针

`native/` 下的小 Swift 命令行程序，做两件事：一是把一段音频放到指定方位播放（渲染交给
`AVAudioEnvironmentNode`），用来戴耳机比较「苹果的定位渲染」和「Chrome 的 HRTF」；二是用
`CMHeadphoneMotionManager` 读 AirPods 的转头姿态，从三个出口之一送出去。两部分独立：可以只试听
（不出姿态、不碰授权），也可以只跑姿态（`--no-audio`，不出声）。

姿态出口有三个：`--pose stdout`（一行一个 JSON）、`--pose native`（Chrome Native Messaging 的帧）、
`--pose ws`（本地 WebSocket）。发送是事件驱动的，一个样本到就发一帧，并按样本的角速度做短时预测；
没有 AirPods 时可以用 `--sim-motion` 走完全相同的处理与发送路径。

这一份只讲 native 程序本身。整条链路的安装入口（扩展、试听页、host 清单）见顶层 [README.md](../README.md)。

## 构建

只用到命令行工具里的 Swift 和 macOS SDK，不需要完整 Xcode：

```
cd native && ./build.sh          # 输出 native/build/probe
./build.sh selftest              # 再编 build/ws-selftest 并跑完 50 项 WebSocket 自检
```

`./build.sh selftest` 在编出 `build/probe` 之后，用 `websocket.swift` 和 `tests/ws-selftest/main.swift`
编出 `build/ws-selftest` 并立刻运行，跑完 50 项自检才结束（握手、长度分档、掩码解帧、分片、多客户端、
ping/pong、close 回显、失败连接、只绑回环等）。自检通过时打印「50 项检查，0 项失败」。

### 为什么要嵌 Info.plist

读 AirPods 姿态要「运动与健身」授权，而授权要求可执行文件带着 `NSMotionUsageDescription`。命令行程序
没有 `.app` 包，只能把 `Info.plist` 塞进 Mach-O 的 `__TEXT,__info_plist` 段，运行时 `Bundle.main` 读的
就是这一份。实测（`native/Info.plist`，561 字节）：

```
otool -l build/probe | grep -A4 __info_plist   # size 应为 0x231 = 561 字节
otool -s __TEXT __info_plist build/probe       # 有 "Contents of (__TEXT,__info_plist) section" 就嵌上了
plutil -lint Info.plist                        # 源 plist 本身合法
```

`otool -s` 按 4 字节小端打印，每个 8 位十六进制组内部要倒序才是原始字节；直接 `xxd -r -p` 拼出来的文件
`plutil -lint` 会失败，这不是嵌入坏了。`build.sh` 里对 `__info_plist` 段做了一次存在性检查，缺失就报错退出。

### `-Xlinker -sectcreate` 那串参数

```
-Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist
```

- **不能省。** 少了这一段，二进制里没有 `NSMotionUsageDescription`，读姿态时授权会失败。
- **不能合并。** `-sectcreate` 是链接器 `ld` 的参数，`swiftc` 不认识；直接写在 `swiftc` 后面会报
  `error: unknown argument: '-sectcreate'`（退出码 1）。四个参数（`-sectcreate`、`__TEXT`、`__info_plist`、
  `Info.plist`）各要独占一个 `-Xlinker`，一个 token 一个 token 地传。

### 架构与版本

- `build.sh` 按 `uname -m` 自动选三元组：arm64 用 `arm64-apple-macosx14.0`，x86_64（Intel）用
  `x86_64-apple-macosx14.0`，Intel 机不用改脚本。
- 部署目标 macOS 14：`CMHeadphoneMotionManager` 从 macOS 14 起可用；`--head-tracking os` 用到的
  `AVAudioEnvironmentNode.listenerHeadTrackingEnabled` 从 macOS 15 起可用，程序里做了版本判断，低版本会
  说明不支持。
- 机器上没有命令行工具时先看 `xcode-select -p`；缺工具就 `xcode-select --install`。

不写脚本时要手敲的等价命令（与原脚本一致，仅供参考）：

```
swiftc -O -target arm64-apple-macosx14.0 -o build/probe main.swift websocket.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist \
  -framework AVFoundation -framework CoreAudio -framework CoreMotion
```

## 试听（可选，用来和 Chrome 对照）

```
./build/probe                                   # 内置低通白噪，正前方
./build/probe --file ~/Music/test.wav --azimuth -30
./build/probe --file ~/Music/test.wav --algo hrtfHQ        # 固定高质量通用 HRTF，和 Chrome 的 HRTF 同性质
./build/probe --file ~/Music/test.wav --head-tracking os   # 苹果自适应渲染 + macOS 自己转 listener
```

运行中按键：`1..5` 切左 60° / 左 30° / 正前 / 右 30° / 右 60°，`,` `.` 方位角 ±5°，`-` `=` 仰角 ±5°，
`a` 循环切算法，`s` 方位扫描，`t` 开关头部追踪，`r` 参考归零，`?` 帮助，`q` 或 Esc 退出。全部选项看
`./build/probe -h`。日志走标准错误，启动时会把当前默认输出设备打出来。用前先把系统输出切到 AirPods。

三个算法值得分开听：`auto`（默认，苹果自适应渲染，最接近「苹果的空间音频定位」）、`hrtfHQ`（固定通用
HRTF，用来隔离「苹果自适应」和「通用 HRTF」的差别）、`equalpower`（最朴素的左右平移，做个下界参考）。

## 姿态：三个出口

姿态源有两个：戴着的 AirPods（`--head-tracking motion`）或内置合成轨迹（`--sim-motion`）。`os` 模式是
让 macOS 自己在内部转 listener，程序拿不到姿态数值，所以不能配 `--pose`。三个出口走同一条发送路径，
只是传输方式不同。先看通用的发送参数：

- **事件驱动**：拿到一个样本就立刻发一帧，不等主循环的 tick。
- `--pose-rate HZ`：发送间隔下限（节流上限），默认 0 不限速。给了上限就会丢样本（不排队、不延后），
  实际间隔是样本间隔的整数倍。
- `--predict F`：按样本角速度外推到「现在」再发，默认 1.0，0 关掉；外推量上限 50 ms。

帧字段（`--pose stdout` 每行一个 JSON）：

```json
{"seq":37,"t":0.481,"q":[0.999500,0.001200,0.030100,0.004400],"yaw":3.21,"pitch":-1.04,"roll":0.42,"rate":[0.031,-1.204,0.008],"st":0.461233,"pt":0.481512,"sent":0.481515}
```

| 字段 | 含义 |
| --- | --- |
| `seq` | 采样序号，从 1 起；被节流丢掉的样本也占号，所以会跳号 |
| `t` | 这一帧对应的秒数（开预测时是外推到的那个时刻，不是样本自己的时刻） |
| `q` | `[w, x, y, z]` 姿态四元数，耳机设备坐标系，未归零（开预测时是外推后的值） |
| `yaw` `pitch` `roll` | 相对归零参考的欧拉角，度，已按 `--yaw-sign` / `--pitch-sign` / `--roll-sign` 取号 |
| `rate` | 可选。样本角速度 `[ωx, ωy, ωz]`，rad/s，未经外推 |
| `st` `pt` `sent` | 可选。样本时刻 / 外推到的时刻（`pt`）/ 这一帧写出的时刻（`sent`），秒，给测延迟和核对预测用 |

后四个字段消费方可以不读，和 `t` 用同一个时钟基（自姿态流启动起的秒数，单调时钟）。角度为零表示「和
按 `r`（或第一条采样）时的朝向相同」；`yaw` 正数向右转。日志和状态行一律走标准错误，不会混进这条流。

### `--pose stdout`

一行一个 JSON（NDJSON），打到标准输出，给人看或给任何进程管道读：

```
./build/probe --no-audio --head-tracking motion --pose stdout
./build/probe --no-audio --pose stdout --sim-motion --sim-hz 25 --sim-age 20   # 没有 AirPods
```

注意：这个出口在 stdout 写不出去时不退出，只在标准错误上报一次并停止发送。要退出就 Ctrl-C 或 `q`。

### `--pose native`（Chrome Native Messaging）

stdin 收命令、stdout 出帧，供扩展 `chrome.runtime.connectNative()` 读。帧格式由 Chrome 定：4 字节小端
长度 + 同一套字段的 UTF-8 JSON（单条上限 1 MB），第一条命令行参数是调用方 origin（程序忽略它）。命令有
`{"cmd":"zero"}`、`{"cmd":"set","yawSign":-1}`、`{"cmd":"stop"}`，未知命令回 `{"type":"error","message":"…"}`。

```
./build/probe --no-audio --head-tracking motion --pose native
```

注意：**这是 Chrome 的 stdin/stdout 通道，stdout 写坏（管道断开）时程序直接退出**，Chrome 那边则视为
host 断开。host 会一直跑到端口断开、收到 `stop`、或 stdin 关闭。Chrome 拉起 host 时不传自定义参数，
所以实际使用时清单的 `path` 指向包装脚本，见下一节。

### `--pose ws`（本地 WebSocket）

在 `127.0.0.1` 上起一个 WebSocket 服务端，每帧姿态发一条文本消息，负载就是 `--pose stdout` 那一行
（带结尾换行），拼起来也是一份合法 NDJSON：

```
./build/probe --no-audio --head-tracking motion --pose ws --port 8765
node -e 'const ws = new WebSocket("ws://127.0.0.1:8765/"); ws.onmessage = e => console.log(e.data.trim())'
```

注意：

- **只绑回环地址。** 输入只在 `127.0.0.1` 上监听，外部接口没有这个端口；默认端口 8765，用 `--port` 改。
  Node 22 以上自带 WebSocket 客户端，一行就能看帧。
- **端口被占直接退出。** 起不来时打印错误并以退出码 **4** 结束，不会留一个没有服务端的进程。
- 同时连几个客户端都行。客户端可以发 ping（回 pong）和 close（回显状态码）；服务端不处理客户端的
  数据帧。客户端来的帧按 RFC 6455 校验：没有掩码、RSV 非零、未知 opcode、控制帧被分片或超过 125 字节，
  都会失败连接（回 close 1002 再断开）。
- 实现只用 Network.framework 与 CryptoKit，没有第三方库。这一层有 50 项自检（`./build.sh selftest`）。

## 延迟

姿态链路改前的主要滞后在原生侧：发送由主循环的 100 ms tick 决定，一秒只发出约 10 帧；改成事件驱动发送
加角速度短时预测后，同一台机器上合成源的发出帧率从 9.95 Hz 升到 25.00 Hz，「样本 → 发出」的等待中位从
21.1 ms 降到 0.002 ms，20 ms 样本年龄下的姿态误差中位从 2.288° 降到 0.042°。三个出口共享同一段发送
逻辑，出口本身的传输差异（WebSocket 与 Native Messaging）都在亚毫秒量级。

改前的对照二进制、合成运动源、WebSocket 量测客户端、每轮结果的原始数据，都留在旧目录
`/Users/mingyang/repository/whited-sepulchre-native-probe/tests/latency`（这一部分没有搬进 `native/`），
要复测或看逐项数字去那里。

## 会触发哪些系统授权

| 功能 | 授权 | 说明 |
| --- | --- | --- |
| 只试听（默认） | 无 | 纯音频播放，不申请任何权限，不弹窗 |
| `--pose stdout` / `native` / `ws` 配 `--head-tracking motion` | **运动与健身** | 第一次读 AirPods 姿态时系统弹窗；`--head-tracking off`（默认）走不到这一步 |
| `--head-tracking os` | 运动与健身（由系统发起） | 打开后由 macOS 自己去读耳机姿态，授权同样可能出现，程序不直接调 CoreMotion |
| `--sim-motion` | 无 | 合成轨迹，不构造 `CMHeadphoneMotionManager`、不读 CoreMotion，不弹任何授权 |

不需要麦克风、屏幕录制、辅助功能或输入监控权限；程序不采集音频输入，不录屏，不模拟键盘。`--pose ws`
只是把姿态换个出口，权限要求和 `--pose stdout` 一样，另外占一个只绑 `127.0.0.1` 的本地 TCP 端口。

### 命令行程序怎么拿到这个授权

前提是可执行文件里带着 `NSMotionUsageDescription`，也就是构建时把 `Info.plist` 嵌进 Mach-O 段
（见「构建」）。**这一步已实测可行**：`otool` 能看到 `__TEXT,__info_plist` 段、`size` 等于 `Info.plist`
的字节数；把段内容还原出来与源文件同 sha256、`plutil -lint` 通过；运行期 `Bundle.main` 也能读到
`NSMotionUsageDescription`、`CFBundleIdentifier`、`CFBundleExecutable`。所以**不用做成 `.app`**：
`codesign -dv build/probe` 把这种二进制报成 `Format=app bundle with Mach-O thin (arm64)`。

下面两件事只能真跑一次才知道，**都是推断，没有实测**：

1. **授权记在谁名下。** `codesign -dv --verbose=2 build/probe` 是 `Signature=adhoc`、
   `flags=0x20002(adhoc,linker-signed)`、`Info.plist=not bound`、`TeamIdentifier=not set`，`Identifier`
   取的是文件名 `probe`。链接器的临时签名没有把 plist 绑进签名，而 TCC 认的是签名标识；加上命令行程序
   从终端启动时「responsible process」通常是终端本身，所以弹窗上可能写终端而不是 probe，授权也可能记在
   终端名下。
2. **弹窗会不会出现。** 系统设置里对应的开关在「隐私与安全性 → 运动与健身」。TCC 的服务名按推断是
   `Motion`（`tccd` 的 `kTCCServiceMotion`）；`tccd` 里另有一个 `kTCCServiceHeadphoneMotion`，它是不是
   用在 AirPods 姿态这条路径上没有核实。被 Chrome 拉起、在服务线程里跑时前台没有窗口，会不会导致弹窗
   不出现也没有核实。

如果第一次跑下来发现授权记不住或弹窗不出现，备选是包成 `.app`（`probe.app/Contents/Info.plist` 用同一
份 + `probe.app/Contents/MacOS/probe` 是可执行文件），再从 Finder 或 `open probe.app` 启动。这条路径
没有做，因为嵌 plist 这一条已经走通。

### 怎么撤销授权

系统设置 → 隐私与安全性 → 运动与健身，把 probe（或弹窗里显示的那个名字，可能是终端）的开关关掉。想清掉
整条记录可以在终端跑 `tccutil reset Motion`；服务名是按 `kTCCServiceMotion` 推的，**没有实测**，而且它会
重置所有程序在这项权限上的记录，不只 probe。

## 和扩展对接（Native Messaging）

顶层 README 的 `./native/install.sh` 一条命令做完这一节的第 1 到第 3 步：需要时编译，按脚本所在位置算出
包装脚本的绝对路径，把清单写进正式版 Chrome 的用户级目录并校验。`./native/install.sh --dry-run` 只打印
步骤和清单的完整内容，不落盘。下面是它写的东西和每个字段的规则，排错或给别的 Chrome 版本手工安装时用。
`path` 指向包装脚本而不是 `probe` 本身，因为 Chrome 拉起 host 时不会传自定义参数。

1. **包装脚本**（仓库里已有）：`native/whited-sepulchre-probe-host`，内容是

   ```sh
   exec "$DIR/build/probe" --no-audio --head-tracking motion --pose native --pose-rate 30
   ```

   它只启动姿态流（不出声、不读键盘），`--pose-rate 30` 是发送间隔下限：AirPods 约 25 Hz，40 ms 一帧不会
   被丢；万一样本更密，压到最多约 30 帧/秒，避免把 Native Messaging 塞满。

2. **清单内容**由 `install.sh` 生成，仓库里没有另存的模板。`./native/install.sh --dry-run` 打印出来的
   就是完整内容，`path` 是本机的绝对路径：

   ```json
   {
     "name": "com.whitedsepulchre.spatial_probe",
     "description": "AirPods 头部姿态 host（whited sepulchre 空间音频探针）",
     "path": "/绝对路径/whited-sepulchre/native/whited-sepulchre-probe-host",
     "type": "stdio",
     "allowed_origins": ["chrome-extension://lpchajlokhmnppgnancdkbfehhkfmkeh/"]
   }
   ```

   - `name`：只能是小写字母、数字、下划线、点，点不能出现在开头/结尾，也不能连着两个点；要和扩展里
     `connectNative()` 的参数逐字相同。
   - `path`：必须是**绝对路径**，指向包装脚本（要可执行）。换目录或移动仓库后重跑一次 `install.sh`。
   - `type`：只有 `stdio` 这一个值。
   - `allowed_origins`：本仓库扩展的 ID 固定为 `lpchajlokhmnppgnancdkbfehhkfmkeh`（由 `manifest.json`
     里固定的 `key` 算出，不受目录影响），不能带通配符。

3. **放到用户级清单目录**（文件名必须与 `name` 一致）。`install.sh` 写的是正式版 Chrome 的这一个：

   ```
   ~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.whitedsepulchre.spatial_probe.json
   ```

   别的版本各读各的目录，要用就把 `--dry-run` 打印的内容手工存过去。Chromium 用
   `~/Library/Application Support/Chromium/NativeMessagingHosts/`，系统级目录是
   `/Library/Google/Chrome/NativeMessagingHosts/`。用户级目录的规则是 `<user-data-dir>/NativeMessagingHosts/`，
   所以带 `--user-data-dir` 启动的 Chrome 读的是那个 profile 目录下的同名子目录。Chrome for Testing 的位置
   有两个说法：官方文档写 `~/Library/Application Support/Google/ChromeForTesting/NativeMessagingHosts/`，
   Chromium 源码里它的默认 profile 目录是 `Google/Chrome for Testing`；哪一个生效没有实测。路径与字段以
   Chrome 官方文档为准：<https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging>。

4. **重载并打开**：在 `chrome://extensions` 重新加载扩展，打开弹窗勾上「头部追踪（需要本机程序）」。
   弹窗显示已开启；页面连上 host 后，转头应能听到声源留在原位。扩展侧 `manifest.json` 里要声明
   `"permissions": ["nativeMessaging"]`，连接只能在服务工作线程或扩展页面里做，内容脚本不能直接调。

`com.whitedsepulchre.spatial_probe` 这个名字在三处必须逐字一致：清单的 `name` 字段、清单文件名、扩展里
`connectNative()` 的参数。

### 排错

Chrome 把 native messaging 的失败写进自己的错误日志：

```
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --enable-logging=stderr --log-level=1 2>&1 \
  | grep -E "native_messag|launch_context"
```

常见原因：清单 JSON 不合法、`path` 不是绝对路径或文件不可执行、`allowed_origins` 里的 ID 和实际不符、
`stdout` 混进了非帧内容（这个程序保证不会）。

### 撤销

1. 弹窗里取消「头部追踪」：后台立刻断开 host，并让所有页面把 listener 复位到正前方。
2. 删掉清单文件，并结束还在跑的 host：

   ```
   ./native/uninstall.sh --kill
   ```

   删完扩展里的 `connectNative` 会立刻失败（`chrome.runtime.lastError` 里是找不到 host 之类）。不带
   `--kill` 时只删清单并列出还在跑的进程；`--kill` 只结束以本仓库 `native/build/probe` 运行的进程，
   `--dry-run` 只打印不动手。

`install.sh` 只写这一份 json，没有写注册表、没有装 LaunchAgent、没有改 Chrome 的其它配置，所以除了这份
json 和仓库里的 `build/probe`，没有别的东西要清。

## 已知的边界

- **拿不到「个性化空间音频」那份 HRTF。** `AVAudioEnvironmentNode` 用的是苹果内置的通用 HRTF（`hrtfHQ`）
  或自适应渲染（`auto`）；用户在系统里扫描耳朵录入的那份个性化配置，苹果没有给第三方程序公开接口。所以
  这个 probe 能回答的是「苹果的通用渲染/自适应渲染和 Chrome 的通用 HRTF 听起来差多少」，不能回答
  「个性化 HRTF 比通用 HRTF 好多少」。
- **系统可能再叠一层。** 如果 AirPods 在控制中心里的空间音频是「头部追踪」，macOS 会对整条输出再空间化
  一次，听到的位置就不只由 `--azimuth` 决定。做对照时把它设成关闭或固定；想听叠加后的效果，另开一组记。
- **两边的信号不完全一样。** probe 用 `--source-mode point`（默认）把整条输入总线当一个点声源，立体声
  文件先并成一点；Chrome 的 `PannerNode(HRTF)` 也按单声道处理输入，两边可比。页面内部有固定 0.35 的
  增益，probe 的 `--gain` 默认 1，要对齐响度就手动调一边。
- **AirPods 的轴向约定没有公开文档，也没有真实佩戴验证过。** `yaw` / `pitch` / `roll` 是按「设备系里脸
  朝前是 -z」推出来的，方向反了用 `--yaw-sign -1`（`pitch` / `roll` 同理）。**没有任何一次真实佩戴验证过
  符号**，第一次戴耳机用时转头看数值变化对不对。`--sim-motion` 绕设备 +y 轴转，走的是同一个换算函数，
  符号对不对和这条是同一个问题，同样没有真实佩戴验证。
- **数字全部来自合成模式，没有真实佩戴的测量。** `--sim-motion` 已经把三个出口、Native Messaging 的帧
  格式与命令、状态行、预测与节流都跑过，它不碰 CoreMotion、不弹授权。真实 AirPods 的样本频率、样本年龄、
  `rotationRate` 噪声和 `yaw`/`pitch`/`roll` 的符号都没有进过这里的任何数字，第一次戴耳机用时把这四项当
  未知。WebSocket 出口那一层另有 50 项自检（`./build.sh selftest`）。

## 旧目录里还留着的东西

下面三件没有搬进 `native/`，仍留在旧目录 `/Users/mingyang/repository/whited-sepulchre-native-probe/`，要
用去那里找：`chrome-hrtf.html`（Chrome 侧的对照页）、`docs/ab-protocol.md`（A/B 对照流程与记录表）、
`tests/latency/`（延迟测量的原始数据与对照二进制，见「延迟」一节）。
