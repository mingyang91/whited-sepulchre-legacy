# 三连 Esc 让全屏窗口退出全屏：根因与修法

## 现象

窗口处于浏览器全屏（macOS 绿色按钮 / 菜单“进入全屏”，或 F11，或扩展调用
`windows.update({state:'fullscreen'})`）时，在列表内的页面连按三次 Esc，标签组被关闭或折叠，
约 1.5 秒后窗口自己退出全屏。

## 根因

Chrome 的“长按 Esc 退出浏览器全屏”。`chrome/browser/ui/exclusive_access/exclusive_access_manager.cc`
（Chromium main，2026-11-21 读取）的 `ExclusiveAccessManager::HandleUserKeyEvent`：

```cc
constexpr base::TimeDelta kHoldEscapeTime = base::Milliseconds(1500);
...
if (event.GetType() == input::NativeWebKeyboardEvent::Type::kKeyUp &&
    esc_key_hold_timer_.IsRunning()) {
  esc_key_hold_timer_.Stop();
} else if (IsUnmodifiedEscKeyDownEvent(event) && !esc_key_hold_timer_.IsRunning()) {
  esc_key_hold_timer_.Start(FROM_HERE, kHoldEscapeTime,
      base::BindOnce(&ExclusiveAccessManager::HandleUserHeldEscape, ...));
}
```

Esc 按下时开始 1.5 秒计时，只有 Esc 松开事件经过同一个管理器才会停表；计时到点时
`FullscreenController::HandleUserHeldEscape` 在“浏览器全屏”（不是页面全屏）下调用
`ExitFullscreenModeInternal()`。该功能 `kPressAndHoldEscToExitBrowserFullscreen` 默认开启。
键盘事件经 `BrowserWebContentsDelegate::PreHandleKeyboardEvent` 进入管理器，也就是说要经过
收到按键的那个标签的 RenderWidgetHost。

旧版 `content.ts` 在第三下 Esc 的 **keydown** 里就发消息，后台随即 `tabs.remove`（关闭模式）或
`tabs.update/highlight` 切走（折叠模式）。实测从第三下按下到标签被关，只有 5–9 ms，远早于手指松开。
标签没了，或者 macOS 上切到别的标签后，这次 Esc 的松开事件就到不了管理器：macOS 的
`RenderWidgetHostViewCocoa` 只放行在同一个视图里有对应按下记录的 keyUp（`_unmatchedKeyDownEvents`），
切换后的新视图会丢掉它。计时器属于窗口，不随标签结束，于是 1.5 秒后窗口退出全屏。
前两下 Esc 不会出问题，因为它们的松开都落在原来的页面上。

被排除的线索：

- `chrome.windows.update(windowId, { focused: true })`：`windows_api.cc` 里不传 `state` 时等于
  `kDefault`，只有 `normal / minimized / maximized` 才调用 `SetFullscreenMode(false)`，
  `focused:true` 只走到 `Activate()`。它也只是折叠模式里第三级兜底，关闭模式根本不会调用，
  而关闭模式同样复现。修复里仍然改成“窗口已聚焦就不调”，省一次窗口级操作。
- 折叠 / 关闭标签组、激活别的标签：`FullscreenController::OnTabClosing / OnTabDeactivated`
  只处理“标签引起的全屏”，浏览器全屏下直接返回。

## 实验（独立 Chromium，`npm run smoke` 里的最后两项）

Chrome for Testing 157（headless，临时 user-data-dir），`windows.update({state:'fullscreen'})` 进入全屏，
用 CDP `Input.dispatchKeyEvent` 发按键，每 250 ms 读一次 `windows.get().state`
（f = fullscreen，n = normal）：

| 场景 | 结果 |
| --- | --- |
| Esc 按下，100–300 ms 后在同一页面松开 | `ffffffffff` 保持全屏 |
| Esc 按下，不松开 | `fffffnnnnn` 约 1.5 s 退出 |
| Esc 按下后立即关掉这个标签 | `fffffnnnnn` 退出 |
| Esc 按下后激活别的标签，松开不发 | `fffffnnnnn` 退出 |

smoke 里用真实扩展复现：旧版 content.ts（按下即触发）三连 Esc 关闭 x.test 后，1.65 s 时窗口为 `normal`（失败）；
新版（松开才触发）为 `fullscreen`（通过），不依赖下面的兜底。

headless 里松开事件发给新激活的标签仍能停表；macOS 真实窗口里它会被 Cocoa 视图丢掉，这一层只能手测。

## 修法

1. `content.ts`：第三下 Esc 按下时只“上膛”，等这次 Esc **松开**（keyup）时才发消息。松开事件先经过
   浏览器的管理器停表，再到页面，所以此时关标签、切标签都不会再留下计时器。按住超过 1.4 s 不触发，
   让 Chrome 自己的长按退出全屏照常工作。代价是动作在松开时发生，晚几十毫秒，感觉不到。
2. `background.ts` 兜底：动作前记下处于 `fullscreen` 的窗口；1.3 秒时仍全屏、1.9 秒时不再全屏的（正好是
   1.5 s 计时到点的那一段），用 `windows.update({state:'fullscreen'})` 恢复。用户在这段之外自己退出全屏不会被拉回。正常情况下用不到；旧标签里还跑着旧 content script
   （扩展重新加载后没刷新的页面）时能挡一下。

## 页面全屏不算 bug

页面元素全屏（Fullscreen API，例如视频播放器的全屏按钮）下，第一下 Esc 就由浏览器退出页面全屏，
走的是 `HandleUserPressedEscape`，与上面的计时无关，这是浏览器的固定行为，扩展拦不住也不该拦。
列表内的站点上 `patch.js` 把 `requestFullscreen` 换成了 CSS 网页全屏，那里 Esc 由 patch.js 自己收起网页全屏。
如果窗口本身也处于浏览器全屏，修复后三连 Esc 只会退出页面全屏并关闭 / 折叠标签，窗口保持全屏。

# 全局暂停为什么在 MAIN world 里扫描媒体

`background.ts` 用 `chrome.scripting.executeScript({ target: { allFrames: true }, world: 'MAIN', func: wsMediaSweep })`
在每个 http(s) 标签的每个 frame 里执行暂停 / 恢复。选 MAIN world 而不是 content script（isolated world），理由有三。

1. 游离的媒体元素只有 MAIN world 看得到。很多站点用 `new Audio()` 或 JS 里创建、从不插进 DOM 的 `<video>` 放声音，
   `querySelectorAll('video,audio')` 找不到它们。`main-core.js` 在 MAIN world 里包了 `HTMLMediaElement.prototype.play`，
   把每个调用过 `play()` 的元素记进一个集合，并通过 `window.__wsMedia()` 暴露出来。isolated world 有自己的一套
   `window` 和原型对象，既看不到这个集合，也拦不到页面调用的 `play()`。
2. 恢复时要用页面自己的 `play()`。MAIN world 里调用的 `m.play()` 会经过 main-core 的包装，元素重新进入登记集合和
   响度均衡的音频图；isolated world 调用的是未包装的原生方法，均衡就接不回去。
3. 被暂停的记录（`window.__wsHold`）要和页面元素同生命周期。它存在 MAIN world 的 `window` 上，页面刷新或跳转时自然清空，
   不会留下指向旧页面元素的记录；service worker 重启也不影响它，因为后台只保存 token（`chrome.storage.session`）。

代价是 MAIN world 里的代码与页面脚本共用全局对象：页面可以改写 `HTMLMediaElement.prototype.pause` 等方法。
wsMediaSweep 只用到元素的标准属性和方法，`__wsHold` 用 `Object.defineProperty` 设为不可枚举，页面一般不会碰到；
真被页面改写时，最坏情况是某个元素暂停或恢复不成功，不会影响其他标签。触发按键的 `keys.js` 仍是 isolated world 的
content script，它只认 `isTrusted` 的真实按键，页面脚本合成的按键触发不了暂停。
跨域 iframe 靠 `allFrames: true` 覆盖；main-core 只注入 top frame，所以 iframe 里只能扫到 DOM 上的 `<video>` / `<audio>`。

# 按标签页定位的空间音频：分配规则、数据通路与已知问题

## 每路的角度怎么定

后台在几种时机重取一遍可听集合（`chrome.tabs.query({ audible: true })`）：`chrome.tabs.onUpdated` 里带上
`info.audible` 的时候、设置变化的时候、有标签被关掉的时候，以及页面刚跑起来来问自己方位的时候。
取出来的集合按标签 index 排序（跨窗口时 index 相同的按窗口），再按路的数量分配水平方位角：

| 可听的标签数 | 水平方位角 |
| --- | --- |
| 1 | 0° |
| 2 | -30° / +30° |
| 3 | -60° / 0° / +60° |
| 4 | -60° / -20° / +20° / +60° |
| 5 | -60° / -30° / 0° / +30° / +60° |
| 6 及以上 | 在 [-60°, +60°] 上均匀分布 |

0° 是正前，负角在左，正角在右。只有可听的标签页拿非零方位，不再发声的回到 0°，也就是关掉声像节点、回到直连。

**只有两路以上同时在发声时才真的插声像节点。** 只响一路时它本来就在正前方，让它过一遍 HRTF 只会把立体声磨成
单声道、顺带改音色，什么也没换来，所以这时发的仍是 `on: false`（直连）。这也意味着方位分配函数返回的那张表里，
「1 路 → 0°」这一格在运行时不会被用到，它只用来表明单路没有左右可分。

**可听不等于接得进音频图。** 后台的分配只认 `Tab.audible`，不看这一路的媒体是不是被 `main-core` 接管过。
跨域且无 CORS 的媒体（例如很多站点把音频流放在另一个域上）是进不了音频图的，这类标签页会照常收到方位，
但页面里没有节点可用，听感上仍是普通立体声。真正的覆盖边界见下面的「已知问题」。

## 数据通路

后台把分配结果经 `chrome.tabs.sendMessage({ type: 'ws-place', on, az, el })` 发给标签页的 content script（isolated），
content 用 `window.postMessage({ __tc: 'place', on, az, el })` 转给页面 MAIN world 的 main-core。main-core 在现有音频图
`MediaElementAudioSourceNode → AnalyserNode → GainNode → DynamicsCompressorNode → destination` 的 gain 与限幅器之间
插入一个 PannerNode，参数是 `panningModel: 'HRTF'`、`rolloffFactor: 0`、`channelCount: 1`、`channelCountMode: 'explicit'`。
位置用 `setTargetAtTime` 平滑过去，时间常数 0.05 秒，坐标 `x = sin(az)·cos(el)`、`y = sin(el)`、`z = -cos(az)·cos(el)`
（-Z 是正前）。本版 el 恒为 0，只走左右和前方这条水平弧线。

设置项 `tc.settings.spatial`（布尔，默认 true）控制开关，popup 里新增一行，写进 `chrome.storage.sync` 后后台重发一遍分配；
关掉时所有标签页收到 `on: false`，回到直连。不需要任何新权限（不引入 tabCapture，也不引入 offscreen）：
每个标签页在自己的 AudioContext 里定位，双耳信号线性相加后由系统混音，所以延迟几乎为零。

## 已知问题（本版不处理）

HRTF 会把输入混成单声道，音乐因此失去原来的立体声宽度：戴耳机时整个声场比原来窄，乐器不再铺开。
HRTF 卷积还会改变音色，同一个声音搬到两个方位上，高频会略有差别。侧向听感比正前更响，本版没有做增益补偿，
所以把某一路摆到左右两侧时会显得大一些。

分配是每次按当前可听集合重算的，没有保持时间，也没有按标签页 ID 固定。因此某个标签页暂停、或可听集合增减时，
其它标签页的方位可能重排：原来在左边的一路，可能因为另一路停了而挪到中间。要让方位稳定，得按标签 ID 记录位置
并加上过渡延迟或迟滞，本版都没有做。

覆盖范围也有边界。只有顶层 frame 的媒体会被接管，main-core.js 是 `all_frames: false`，跨域 iframe 里的播放器接不到定位。
跨域且没有 CORS 的媒体本来就进不了音频图，纯 WebAudio 站点（不走 media element）也接不到。
方案 B（tabCapture + offscreen 接管整个标签页的音频）能做到更彻底的覆盖，本版不做。

## 自动化测试怎么验音频图

`test/e2e.mjs` 里的空间音频那几项不只看页面自己报的状态（`window.__wsSpatial()`，只读快照，不含 AudioNode 本身），
还用 CDP 的 `WebAudio` 域看浏览器自己认的图：在导航之前先对那个标签页的 session 打开域，之后扩展建的每个节点
（`WebAudio.audioNodeCreated` 的 `nodeType`）和每条连边（`WebAudio.nodesConnected` 的 `sourceId` / `destinationId`）
都会报出来。这样「gain → Panner → 限幅器」与「on: false 时 gain 又直连限幅器」是浏览器给的事实，
不是扩展自己记的账。注意事件名是复数 `nodesConnected`，字段名是 `sourceId`/`destinationId`。

两个实测出来的坑：headless 里真实播放音频的标签页 `Tab.audible` 会是 `true`（`<video muted>` 不算），可以据此做端到端；
但 Chrome 把「刚才响过」也算发声，暂停后要约 2.5 秒 `audible` 才回落，所以「停掉一路」这类断言得轮询到回落，别用固定 sleep。

## macOS 与 AirPods 的前置条件

macOS 若开着「空间化立体声」（菜单栏或控制中心的音频输出设置，Apple 支持文档 102469），会在扩展的 HRTF 之上
再叠一层系统空间化，试听时方位会模糊，应先关掉。AirPods 进入通话模式（有任何标签页在用麦克风）时输出变单声道，
空间化失效，这时听不到定位，通话结束后恢复。
