# whited sepulchre

Chrome MV3 扩展：三连 Esc 收起当前域名的标签组，三连空格全局暂停 / 恢复媒体，
列表内站点的补丁（离焦守卫 + 网页全屏），以及多标签页的响度均衡。

源码在 `src/*.ts`。`npm run build` 用 tsc 编译并把 JS 复制到根目录，`npm run check` 做类型检查并禁止 any，
`npm run smoke` 启动一个独立的 Chrome for Testing（临时 user-data-dir，跑完删除）做单测与端到端测试。

空间音频与头部追踪的构建、安装、试听和撤销见下文「空间音频与头部追踪」。原生姿态探针的源码在 `native/`，
单文件试听页在 `tools/spatial-test.html`，模拟姿态源在 `tools/sim-pose.mjs`。

## 2.7 更新说明：从新路径加载

### 怎么从新路径加载

1. 在本仓库运行 `npm install`（只第一次需要），然后 `npm run build`。若仓库根目录有 `seed-settings.json`，
   构建会打印 `seed.js：N 个域名`。
2. 打开 `chrome://extensions`，找到旧的 whited sepulchre（ID `dnfipikgpemnchpgcieaagmhaampkcbm`，
   路径 `~/Downloads/whited-sepulchre`），点“移除”。
3. 打开右上角“开发者模式”，点“加载已解压的扩展程序”，选择 `~/repository/whited-sepulchre`。
4. 新条目的 ID 应为 `lpchajlokhmnppgnancdkbfehhkfmkeh`。打开扩展的弹窗，确认域名列表是原来的 9 个。

### ID 为什么不再变

未打包扩展的 ID 默认由所在路径算出，所以搬目录 ID 就会变，`chrome.storage.sync` 里的设置也跟着丢。
现在 `manifest.json` 里有固定的 `key`（一把 RSA 公钥），Chrome 改由这把公钥算 ID：
SHA-256 的前 32 个十六进制字符，再把 0–f 映射成 a–p。之后无论放在哪个目录，ID 都是
`lpchajlokhmnppgnancdkbfehhkfmkeh`。对应私钥在仓库之外的 `~/.config/whited-sepulchre/key.pem`，
只有打包成 .crx 时才用得到，平时不需要。新 ID 与旧 ID 不同，所以这一次仍要手动迁移设置，见下一节。

### 设置如何迁移

旧条目的设置存在旧 ID 名下，新 ID 读不到。首次安装（`runtime.onInstalled` 的 `install`）时，
如果 `chrome.storage.sync` 里还没有 `tc.settings`，后台用打包进扩展的种子初始化：

- 有 `seed-settings.json`（内容是 `tc.settings` 的值，已 gitignore）时，`npm run build` 生成 `seed.js`
  （同样 gitignore），后台读它；
- 没有时用代码里的默认值（两个示例域名）。

种子只在 storage 为空时写入，之后的修改不会被覆盖。storage 键仍是 `tc.settings`。

### 三项新功能

- **工具栏图标三态。** 新图标是一座粉白的拱顶墓，墓门被白幕遮住一半。当前页面域名不在列表中时是
  黑白的普通样式；在列表中时变成红色描边并带一个红点；全局暂停时变成灰色并带暂停徽章，优先级最高。
  切换标签、标签地址变化、切换窗口、修改设置、进入或退出暂停时都会刷新。
- **三连空格全局暂停 / 恢复。** 在任意 http(s) 页面连按三次空格（每次间隔不超过 600 ms），所有标签页里
  正在播放的视频和音频都会暂停，包括跨域 iframe 里的。再连按三次空格，只恢复刚才被暂停的那些；
  原本就停着的、或暂停期间你自己放起来又停下的，不会被恢复。在输入框、文本框、可编辑区域里打字不会触发。
  前两下空格页面会照常处理，播放器可能先停一下再播，这是预期的；第三下空格不交给页面，免得播放器又切一次。暂停状态存在 `chrome.storage.session`，
  后台被回收后不丢，浏览器重启后自动回到未暂停。暂停期间新开的页面不会被拦截，但图标保持暂停样式，
  直到你恢复。弹窗顶部显示是否处于暂停，并有一个按钮做同样的切换。
- **弹窗加入 / 移除当前域名。** 当前标签的域名（去掉 `www.`）不在列表中时，弹窗显示“把 <域名> 加入列表”，
  点击后立即生效，图标随之变色；已在列表中时显示“已在列表中”和一个移除按钮。列表与站点补丁一样包含子域名：
  列表里有 `example.com` 时，`jp.example.com` 也算在列表中，弹窗会写明“已在列表中（example.com）”，移除按钮移除的就是这一条。

### 修复：三连 Esc 不再让窗口退出全屏

窗口处于全屏（macOS 全屏或 F11）时，三连 Esc 以前会在约 1.5 秒后让窗口退出全屏。原因是 Chrome 的
“长按 Esc 1.5 秒退出全屏”计时：扩展在第三下 Esc 按下时就关掉或切走了标签，这次 Esc 的松开事件到不了浏览器，
计时没被停下。现在第三下 Esc 在松开时才触发；另外后台在 Chrome 那个 1.5 秒计时到点前后检查一次，若窗口正好在那时离开全屏就恢复。
页面元素全屏（视频播放器的全屏按钮）下按 Esc 退出页面全屏是浏览器自身的行为，不受影响。
根因、证据和实验见 [NOTES.md](NOTES.md)；全局暂停为什么在页面的 MAIN world 里扫描媒体，也写在那里。

### 需要你手测的部分

自动测试跑在 headless 的 Chrome for Testing 里，下面几项只能在你自己的 Chrome 里确认：

1. macOS 真全屏：用绿色按钮或“显示 → 进入全屏”让窗口全屏，在列表内页面连按三次 Esc，窗口应保持全屏。
   关闭模式和折叠模式各试一次。macOS 会丢掉“切到别的标签后”的 Esc 松开事件，这一层 headless 测不到。
2. 真实站点上的三连空格：在一个视频站播放、另一个标签放音乐，三连空格应都停下，再三连空格都恢复；
   提前手动暂停的那个不应被恢复。部分站点的自定义播放器可能在前两下空格时自行暂停 / 播放。
3. 工具栏图标在浅色和深色工具栏上的观感，以及 16px 下是否容易辨认。
4. 旧扩展移除、新路径加载后，弹窗里的 9 个域名、折叠范围和动作是否与原来一致。

## 空间音频与头部追踪

戴上耳机，同时放声音的标签页会分居左右，你能听出哪一路来自哪个方向。后台只盯当前正在发声（audible）的标签页：
把可听的标签按 index 排好（和标签栏从左到右一致），两路分到左右各三十度，三路是左中右，四路和五路用固定的位置
展开，六路及以上在左右六十度之间均匀铺开。只有一路在响时不插定位节点，它保持原来的普通立体声；某个标签页不再
发声时它回到直连，剩下的标签页按当前这套可听集合重新排一次。

声音的走向是：后台算好每路的角度，经 `chrome.tabs.sendMessage` 发给标签页里的 content script，content 再转给
页面 MAIN world 的音频核心，核心在现有的增益节点和限幅器之间插一个 HRTF 的声像节点，并用平滑过渡把位置推过去。
本版只做左右和前方这条水平弧线，没有高度，也没有前后纵深。

开关在弹窗里，默认打开，改动立刻生效：关掉后所有标签页马上回到不做定位的普通立体声，不用刷新页面。
定位本身不需要额外权限：每个标签页在自己的音频上下文里合成，几路声音由系统在输出端相加。头部追踪另算，
它用 `nativeMessaging` 权限连本机 host，清单、授权和撤销见下面几节。

听感上的代价和边界写在 [NOTES.md](NOTES.md) 的「已知问题」一节，动手听之前建议先看那里的 HRTF 音色与宽度说明，
以及「macOS 与 AirPods 的前置条件」。

### 一次性准备：构建原生程序、装 host、开开关

**1. 构建原生程序。** 只在第一次或改了 `native/` 的源码后需要。需要 macOS 14 以上和命令行工具（缺了就 `xcode-select --install`）。

```sh
cd native && ./build.sh        # 产出 native/build/probe，Info.plist 已嵌入
```

`./build.sh selftest` 另外编出 `build/ws-selftest` 并跑 50 项 WebSocket 自检。

**2. 装 host 清单。** 扩展不会替你写这份文件，也不会替你启动程序。

```sh
cp native/com.whitedsepulchre.spatial_probe.json.example \
   "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.whitedsepulchre.spatial_probe.json"
```

然后把清单里的 `path` 改成 `<仓库的绝对路径>/native/whited-sepulchre-probe-host`。它必须指向包装脚本，不能直接指向 `probe`：Chrome 拉起 host 时不传自定义参数，包装脚本才带上 `--no-audio --head-tracking motion --pose native` 这些开关。`allowed_origins` 已经写死为扩展 ID `lpchajlokhmnppgnancdkbfehhkfmkeh`，不要改。Chrome for Testing 用 `Google/ChromeForTesting/NativeMessagingHosts/`；文件名必须与 `name` 一致。

没有 AirPods 也可以先把链路走通：把 `path` 指向 `tools/sim-pose.mjs`（已可执行，40 Hz 正弦 yaw）。它不碰 CoreMotion、不触发授权，只适合核对数值，不能代替真实听感。

**3. 重载扩展。** 打开 `chrome://extensions`，对本仓库那一条点重载。`native/`、`tools/` 这些目录不影响扩展加载，`manifest.json` 不用改。

**4. 勾开关。** 弹窗里的空间音频开关默认打开；下面一行「头部追踪（需要本机程序）」默认关，勾上后后台才会去连 host。第一次真正读取 AirPods 姿态时，系统会弹「运动与健身」授权。

### 戴耳机听

**扩展本体。** 让两个标签页同时放声音，两路应分居左右；关掉弹窗里的开关，两路立刻叠回中间，再开又分开。三路同时响时，按标签栏顺序中间的那一路应在正前方。

**试听页。** `tools/spatial-test.html` 是单文件、自包含的页面，双击用 Chrome 打开即可，不依赖扩展，也不需要网络。第 7 节是离线渲染的自检数据。

试听页的头部追踪一节需要另起一个本机姿态源，再在页面里点「连接本机姿态源」（默认 `ws://127.0.0.1:8765`）：

```sh
native/build/probe --no-audio --head-tracking motion --pose ws     # 真实 AirPods
native/build/probe --no-audio --pose ws --sim-motion               # 合成轨迹，无授权
```

**A/B 三组，一次听一组：**

1. 扩展的方位开关开 / 关：同一段音乐放在两个标签页，开是左右分开，关是普通立体声。
2. 试听页的「响应」选「平滑（旧）」/「跟手（新）」：同一次转头，跟手应该更快接上。这一版把扩展与页面的平滑常数都降到 4 ms，25 Hz 姿态帧下 yaw 60° 的 95% 响应从约 61 ms 降到约 18 ms。
3. 试听页的 HRTF / equalpower：HRTF 有前后与上下（上下本来就弱），equalpower 只分左右。

盲测模式随机放一个位置，猜完再揭晓，用来排除「知道答案就脑补方位」。

**前置条件：** macOS 的「空间化立体声」关掉，否则会在扩展的 HRTF 之上再叠一层；AirPods 一旦被任何标签页占用麦克风就切通话模式，输出变单声道，定位消失，通话结束后恢复。

### 撤掉

1. 弹窗里取消「头部追踪」：后台立刻断开 host，页面把 listener 复位到正前方。关掉空间音频开关则所有标签页回到普通立体声。
2. 删清单：

   ```sh
   rm "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.whitedsepulchre.spatial_probe.json"
   ```

3. 若 host 还在跑：`pkill -f sim-pose.mjs`，或 `pkill -f native/build/probe`。
4. 授权：系统设置 → 隐私与安全性 → 运动与健身，关掉 probe（或弹窗里显示的那个名字）。`tccutil reset Motion` 会重置所有程序在这项权限上的记录，这一步没有实测过。

### 边界与细节

HRTF 把每一路混成单声道，原来铺开的立体声会变窄，音色也略有变化；方位按当前可听集合重算，某一路停下后其它路可能重排；只有顶层 frame 的媒体会被接管。分配规则、数据通路、自动化测试方法和这些取舍写在 [NOTES.md](NOTES.md) 的对应几节。

原生程序的全部参数、三种姿态出口、帧格式、授权与排错写在 [native/README.md](native/README.md)。真实 AirPods 的姿态频率、样本年龄、轴向符号和授权归属都没有实测，第一次戴耳机用时按未知对待。

