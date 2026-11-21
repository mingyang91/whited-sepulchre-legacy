# whited sepulchre

Chrome MV3 扩展：三连 Esc 收起当前域名的标签组，三连空格全局暂停 / 恢复媒体，
列表内站点的补丁（离焦守卫 + 网页全屏），以及多标签页的响度均衡。

源码在 `src/*.ts`。`npm run build` 用 tsc 编译并把 JS 复制到根目录，`npm run check` 做类型检查并禁止 any，
`npm run smoke` 启动一个独立的 Chrome for Testing（临时 user-data-dir，跑完删除）做单测与端到端测试。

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

## 按标签页定位的空间音频

戴上耳机，同时放声音的标签页会分居左右，你能听出哪一路来自哪个方向。后台只盯当前正在发声（audible）的标签页：
把可听的标签按 index 排好（和标签栏从左到右一致），两路分到左右各三十度，三路是左中右，四路和五路用固定的位置
展开，六路及以上在左右六十度之间均匀铺开。只有一路在响时不插定位节点，它保持原来的普通立体声；某个标签页不再
发声时它回到直连，剩下的标签页按当前这套可听集合重新排一次。

声音的走向是：后台算好每路的角度，经 `chrome.tabs.sendMessage` 发给标签页里的 content script，content 再转给
页面 MAIN world 的音频核心，核心在现有的增益节点和限幅器之间插一个 HRTF 的声像节点，并用平滑过渡把位置推过去。
本版只做左右和前方这条水平弧线，没有高度，也没有前后纵深。

开关在弹窗里，默认打开，改动立刻生效：关掉后所有标签页马上回到不做定位的普通立体声，不用刷新页面。
这一版不需要任何新权限，每个标签页在自己的音频上下文里定位，几路声音由系统在输出端相加，所以延迟几乎没有。

听感上的代价和边界写在 [NOTES.md](NOTES.md) 的「已知问题」一节，动手听之前建议先看那里的 HRTF 音色与宽度说明，
以及「macOS 与 AirPods 的前置条件」。

### 自己听一遍

自动测试跑在 headless 的 Chrome for Testing 里，听感只能由你在自己的耳机上判断，下面几项请手动确认：

1. **左右分开。** 开两个标签页各放一段音乐，让两路同时响，应能听到一左一右，而不是叠在脑袋中间；
   两路放同一首曲子时最容易分辨。把弹窗里的开关关掉，两路应立刻回到正常立体声、方位消失；再打开方位回来。
2. **左中右。** 三个标签页同时响，按 index 排序的中间那一路应来自正前方正中，左右两路分居两侧。
3. **macOS 系统空间音频先关掉。** 系统里若开着「空间化立体声」（菜单栏或控制中心的音频输出设置，
   Apple 支持文档 102469），会在扩展的 HRTF 之上再叠一层空间化，方位会糊掉。试听前先把它关掉。
4. **AirPods 通话模式。** 只要有任何标签页在用麦克风，AirPods 会切到通话模式，输出变成单声道，这时听不到定位，
   通话结束后恢复。
5. **响度均衡照旧。** 空间节点插在增益和限幅器之间，均衡那条链路没有动。页面右下角的均衡面板（HUD）
   读数与各标签页的增益调整应与以前一样工作。

## 头部追踪（实验，默认关）

打开弹窗里的「头部追踪（需要本机程序）」后，扩展用 Chrome Native Messaging 连本机的
`com.whitedsepulchre.spatial_probe` host，把每一帧 AirPods 姿态（四元数）送到每个标签页，更新该页
`AudioContext.listener` 的 forward / up。声音仍由页面里的 `PannerNode(HRTF)` 合成，不接管音频输出；
转头时声源留在房间原位，听到的方向跟着头变。姿态不会改变声像节点的坐标，只改变听者的朝向。

开关默认关。关着时扩展不连 host；打开后连不上就按 1 秒、5 秒、30 秒、5 分钟的间隔静默重试，
不往控制台刷错误。host 不在是默认状态，扩展的其它功能不受影响。

### 装 host（这几步留给你做，扩展不会替你写清单或装程序）

1. 选一个 host 可执行文件：
   - 没有 AirPods：用仓库里的 `tools/sim-pose.mjs`，它按 40 Hz 输出慢速正弦 yaw，已经可执行；
   - 有 AirPods：用 `~/repository/whited-sepulchre-native-probe/probe`，但它需要
     `--no-audio --head-tracking motion --pose native --pose-rate 30` 这些参数，而 Chrome 拉起 host 时
     不会传自定义参数。写一个可执行包装脚本，例如 `~/bin/whited-sepulchre-probe-host`：

     ```sh
     #!/bin/sh
     exec /Users/mingyang/repository/whited-sepulchre-native-probe/probe \
       --no-audio --head-tracking motion --pose native --pose-rate 30
     ```

     再 `chmod +x`，把清单的 `path` 指向这个包装脚本。
2. 把清单复制到 Chrome 的用户级目录，再把 `path` 改成第 1 步的绝对路径：

   ```sh
   mkdir -p "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
   cp tools/com.whitedsepulchre.spatial_probe.json.example \
      "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.whitedsepulchre.spatial_probe.json"
   ```

   Chrome for Testing 用 `Google/ChromeForTesting/NativeMessagingHosts/`。文件名必须与 `name` 一致。
3. 在 `chrome://extensions` 重新加载扩展，打开弹窗勾上「头部追踪」。弹窗会显示已开启；
   页面里连上 host 后，转头应能听到声源留在原位。

### 撤掉

1. 弹窗里取消「头部追踪」：后台立刻断开 host，并让所有页面把 listener 复位到正前方。
2. 删除上面那份清单文件。
3. 若 host 还在跑，结束它（模拟源可用 `pkill -f sim-pose.mjs`；probe 按它的退出键或 `kill`）。

### 实测数字（headless Chrome for Testing + 模拟 host）

`npm run smoke` 把清单写进临时 profile 的 `NativeMessagingHosts/`，用 `tools/sim-pose.mjs` 走完整条链路，
不改真实 Chrome 配置。40 Hz 的模拟源在页面里测到约 38.7 帧/秒；相邻帧到达间隔的中位数约 26.0 ms。
端到端额外延迟（每一帧减去观测到的最快一帧，跨进程时钟偏移按最小观测值估计）中位数约 0.19 ms、
p95 约 0.33 ms。这个办法只能分辨延迟的相对抖动，最快的那个样本把时钟偏移和最小传输延迟一起吸收进去了，
所以不要把 0.19 ms 当成绝对单向延迟。真实 AirPods 的姿态、授权弹窗和听感没有在这一轮验证。
