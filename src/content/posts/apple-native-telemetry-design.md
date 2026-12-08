---
title: "面向 Apple 平台的原生遥测设计"
recommended: true
slug: apple-native-telemetry-design
publishedAt: "2027-01-01 12:00:00"
summary: "从日志系统到遥测系统，回答上次没有答完的问题，也弥补上一次的遗憾。"
tags: [iOS, Swift, 架构, 可观测性]
category: "备忘录"
hero: /images/apple-native-telemetry-design.webp
heroLayout: illustration
toc: true
math: false
draft: false
---

## 从日志系统到原生遥测

去年写[《日志系统设计》](/posts/ios-logging-system-design/)时，大部分精力都被日志本身和鉴权绕了进去：把不少本不属于 `Log` 的职责塞进了日志层，而真正棘手的 `Traces` 与上下文传播，最后只留了一句“交给团队约定”草草收尾。

整一年，又一次回到了这里。今年重新动手，想在去年的基础上再往前走一步，完整走完遥测三大支柱：**Logs / Traces / Metrics**——重新界定 `Log` 的身份，把多余的逻辑剥离出去，让每一块能力都回到各自该在的位置。而这次我们来聊聊面向 Apple 平台的原生遥测体系应该怎么设计。

## 基础能力建模

当一个遥测系统同时涵盖 Logs、Traces 和 Metrics 时，最容易犯的错并不是“抽象不够”，而是把 Core 写成杂物间——顺手把上传队列、后端适配、配置解析甚至业务状态全都塞进去。

实际上，底座的难点恰恰在于**克制**：只放三支柱真正共用的纯值类型，外加一个极简的注册入口，不放任何具体管线和外部依赖。沿着这个标准筛下来，留在底座里的数据模型其实只有四样，其中最核心的是 `Metadata`。

### 结构化 Metadata

单靠一条消息字符串或一个操作名，很难在事后还原现场。不管是日志里的重试次数、Span 上的 HTTP 方法，还是指标附带的失败原因，三支柱都需要一套统一的方式来携带额外的结构化字段。

如果在接口层直接要求业务拼装复杂类型，写起来会非常别扭；反过来，如果把 `[String: Any]` 一路透传到管道深处，不仅在 Swift 6 并发模型下无法保证 `Sendable`，每个下游 Exporter 还得各自处理类型转换和非法值。

更稳妥的做法是在边界上做一次折中：**入口兼容字面量和 `[String: Any]`，在进入处理管线之前，统一收口为递归强类型的 `MetadataValue`**：

```swift
public typealias Metadata = [String: MetadataValue]

public enum MetadataValue: Equatable, Sendable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case bytes(Data)
    case array([MetadataValue])
    case object(Metadata)
}
```

> 另外这块整体在[《只是想暂存一段 JSON》](/posts/storing-json-with-codable/)里单独拆解过，那边说得会更详细一些，感兴趣的可以看看。

### 其余三样

除了 `Metadata`，底座里只再留了三个轻量值类型：

- **`TelemetryCategory`**：统一日志、Span 与采样表的分类标识，让业务声明和全局规则说同一种语言；
- **`ErrorInfo`**：跨日志与 Span 共享的不可变错误快照，用于安全地跨线程导出或落盘；
- **`TraceParent`**：W3C Trace Context 的值载体（字段细节见[《日志系统设计》](/posts/ios-logging-system-design/#52-traceparent)）。放在底座而不是 Trace 内部，是为了让 Log 只认得这个值就能关联链路，不必反向依赖整个 Tracing 系统。

外加一个支持运行时热替换的极简全局注册表，用来承接三条支柱的 `register`。底座到这里就够了，剩下的状态、生命周期和扩展点，留给三支柱各自回答。

## 再谈 Logs

### 一条足够自由的加工管线

这一轮重构里，日志部分最核心的变化是把整条处理链路收口进了 `LogRecorder`，用一条清晰的管线串起前置过滤、上下文增补、统一脱敏与多出口分发：

<figure style="margin-inline: 0;">
  <img src="/images/telemetry-log-pipeline.svg" width="980" height="352" alt="LogRecorder 横向处理管线：实时日志经 Level Gate 过滤、构造 LogRecord、在调用线程同步执行 LogEnricher 捕获 Active Context、统一执行一次 LogRedactor 脱敏后分发到 Console 与 File/Remote 出口；历史归档回放跳过 Enricher 直接合流进 Redactor。" style="width: 100%; max-width: 100%; box-shadow: none; border-radius: 0;" />
  <figcaption>LogRecord 在 LogRecorder 中的流向：先前置过滤，再同步增补上下文，最后一次脱敏、多出口分发。</figcaption>
</figure>

中间处理层的核心抽象其实只有一行协议签名：

```swift
public protocol LogRecordProcessor: Sendable {
    func process(_ record: LogRecord) -> LogRecord
}
```

放回整条管线里，四个环节的职责非常明确：
- **前置过滤（Level Gate）**：`minimumLevel` 在构造 `LogRecord` 之前先拦一道，配合 `@autoclosure` 让低于阈值的日志直接短路，不触发无谓的字符串插值与字典构造；
- **`LogEnricher`（增补）**：在日志入队前于调用线程同步捕获动态环境上下文（比如当前用户态或活跃的 `TraceParent`）；
- **`LogRedactor`（脱敏）**：在分发给控制台、文件或远端出口之前统一脱敏一次，即便是历史归档记录回放，也能跳过 Enrich 直接复用同一套脱敏策略；
- **`LogExporter`（出口）**：只负责把最终结果交给控制台、文件或远端上传队列，彼此隔离。

落在调用形态上，宿主和业务的边界一眼就能看清：

```swift
// App 启动时：注册全局管线（阈值过滤 → 增强 → 脱敏 → 多出口分发）
Log.register(
    recorder: LogRecorder(
        minimumLevel: .info,
        enrichers: [.traceParent, UserContextEnricher()],
        redactors: [RemoveTokenRedactor()],
        exporters: [OSLogExporter(), FileLogExporter()]
    )
)

// 业务侧：只声明自己的分类与局部上下文，不感知任何出口
let playback = Logger(
    category: .playback,
    metadata: ["playback.session_id": sessionID]
)

// 调用处：自定义每一个调用行的内容
playback.info("Retrying request", metadata: ["attempt": 2])
```

更有意思的一点在于，**当 `Metadata` 和这套 `Processor` 管线结合起来时，`Metadata` 实际上自然演化成了管线里的 `Context`**。业务初始化 `Logger` 或单次打日志传入的字段，会随着 `LogRecord` 一路往下流：前一个 Enricher 写入的标记，后一个 Enricher 可以直接读取并继续加工，下游的 Redactor 和 Exporter 也能据此做差异化处理。不用额外发明一套笨重的 `LogContext`，扩展能力就已经足够自由。

### 把不该属于 Log 的请出去

顺着上面这条管线重构完，再回头看去年的代码，会发现不少东西其实已经可以自然拿掉了：

- `LogExporter` 的扩展性已经足够自由，以前单独写的 `LogStore`（落盘、本地检索）以及中途尝试内置的 OpenTelemetry、Datadog 适配器，都没必要再留在核心库里——想写库还是接远端，直接挂在出口上就行；
- 去年顺手挂在 `Logger` 上的 `OSSignposter` 耗时测量，当年没有 Tracing 时确实没别的地方放，如今三支柱补齐，它也终于有了更合适的去处。

它们并不是被强行砍掉的，而是在管线和边界理顺之后，自然从 `Log` 里退了出去。

### 源码跳转的遗憾

最后一个困扰了我几年的老遗憾，是封装 `os.Logger` 后的调试体验——只要外面包一层自己的 `Logger`，Xcode 实时控制台右侧的源码跳转箭头就会全部指回封装层，而不是业务真正打日志的那一行。过去总看到各种文章说这是系统限制、做不了，自己以前也没沉下心去解。

借着 Swift Macro，其实十几行代码就能把思路反过来：**控制权留在管线里，真正的写入点留在业务现场。**

```swift
// Logger 入口：用默认参数在业务调用处捕获现场（helper 只需原样透传 callSite）
public func debug(
    _ msg: @autoclosure () -> String,
    callSite: LogCallSite = #logSite()
)

// #logSite() 在调用处展开的核心：把带 #sourceLocation 的原生写入闭包打包传进管线
._macro(fileID: file, function: #function, line: line, column: column) { logger, level, publicPrefix, privateSuffix in
    if let privateSuffix {
        #sourceLocation(file: sourceFile, line: sourceLine)
        logger.log(level: level, "\(publicPrefix, privacy: .public)\(privateSuffix, privacy: .private)")
        #sourceLocation()
    } else {
        #sourceLocation(file: sourceFile, line: sourceLine)
        logger.log(level: level, "\(publicPrefix, privacy: .public)")
        #sourceLocation()
    }
}
```

因为 `os.Logger.log` 的 `privacy` 必须是编译期常量，宏里才拆成 `publicPrefix` 和 `privateSuffix` 两个固定槽位；整条过滤、Enrich、脱敏管线跑完后，由实时控制台出口（单独拆出的 `CallSiteLogExporter`，不污染普通文件/远端出口）按需决定把内容填进纯公开、纯私有，还是“公开前缀（如 `traceparent`）+ 私有正文”，隐私策略依然完全握在出口手里。当然，Release 优化构建下编译器合并调用点仍可能导致控制台行号偏移，但持久化记录里的 `LogRecord.location` 依然保留着准确的源码位置。

对我而言，这十几行代码真正补齐了当年那块遗憾：**在 Apple 平台上做抽象，不必以牺牲原生工具链的手感为代价。**

## Traces 系统设计

日志记录的是离散的“点”，但排查客户端问题时，真正能解释因果的往往是一段有起点、有终点、有父子嵌套的“区间”。在链路追踪里，一次具体的操作叫作一个 **Span**（比如一次下单或一次网络请求），而标识“它属于哪条链路、当前是哪一个 Span”的那张不可变名片，就是 **`SpanContext`**。去年在[《日志系统设计》](/posts/ios-logging-system-design/#53-context-的角色)里，我把 `Context` 的作用域与传播方式留给了“团队约定”；这一节从这里接上。

### SpanContext 与 TraceScope

在看怎么记录一次操作之前，先把“链路身份怎么在执行流里传播”这件事单独解决。`SpanContext` 是一个轻量的不可变值，只携带 W3C `traceParent`、`traceState` 以及是否来自远端上游的标记，不包含任何可变状态或生命周期控制：

```swift
/// 不可变的链路身份与传播状态，可安全跨线程、跨进程传递
public struct SpanContext: Sendable, Hashable, Codable {
    public let traceParent: TraceParent
    public let traceState: TraceState
    public let isRemote: Bool
}
```

为了让嵌套操作、日志 `.traceParent` Enricher 和出站网络请求自动接上同一条链路，系统需要一个全局统一的传播槽位 `TraceScope.current`：

```swift
public enum TraceScope {
    @TaskLocal public static var current: SpanContext?
}
```

这里有两个很关键的决定：
- **为什么用 `@TaskLocal`**：普通全局变量在并发任务下会互相覆盖，传统 `ThreadLocal` 又扛不住 `async/await` 挂起后切换线程；`@TaskLocal` 通过 `TraceScope.$current.withValue(context) { ... }` 把身份绑定在当前作用域及其派生的子 Task 树上（`Task.detached` 除外），跨越 `await` 依然不丢，离开闭包自动恢复原值；
- **为什么只放不可变的 `SpanContext?`**：隐式沿调用链往下传的只能是“身份”。下游子任务和日志 Enricher 只需要知道父节点是谁，不该拿到任何写权限或生命周期控制权；同时跨进程请求刚进来、还没开启本地 Span 时，也能先把从请求头提取出的 `SpanContext(isRemote: true)` 直接绑进 `TraceScope.current`。

### Span 与 withSpan

身份传播打通之后，再来看真正代表“一次进行中的操作”的句柄——`Span`：

```swift
/// 一次进行中的操作句柄：负责记录本次操作的字段与事件（刻意不暴露 end 方法）
public protocol Span: Sendable {
    var context: SpanContext { get }
    func setMetadata(_ value: MetadataValue, forKey key: String)
    func addEvent(_ event: SpanEvent)
}
```

对于绝大多数生命周期和代码块一致的操作，对外最常用的 API 是闭包式的 `withSpan`：

```swift
try await withSpan("Confirm purchase", category: .checkout) { _ in
    try await withSpan("POST /orders", ofKind: .client) { span in
        span.setMetadata("POST", forKey: "http.method")
        try await send("/orders")
        logger.info("Order accepted") // 通过 .traceParent enricher 自动关联当前 Span
        span.addEvent(SpanEvent("Order accepted"))
    }
    try await withSpan("POST /payments", ofKind: .client) { _ in
        try await send("/payments")
    }
}
```

`withSpan` 正好把“局部操作权限”与“全局身份传播”合在了一起——**一显一隐**：
- **显式交给当前闭包的是 `Span`**：只有当前操作自己拿到 `{ span in ... }`，可以补充本次请求的 `metadata` 与事件；因为协议上没有 `end()`，结束时机依然由外层 `withSpan` 牢牢掌握；
- **隐式播给下游的是 `SpanContext`**：进入闭包时通过 `TraceScope.$current.withValue(span.context)` 绑定上下文，内部嵌套的 `withSpan` 与日志 Enricher 自动继承父级身份；闭包正常返回或抛错时，自动结束 Span、记录并原样重抛错误、恢复外层上下文。

异步版本还通过 `isolation: isolated (any Actor)? = #isolation` 保留调用方的 actor 隔离；Span 在启动时也会锁定创建它的 `Tracer`，即使挂起期间 App 重新注册了全局配置，依然会回到最初的 `Tracer` 结束。

### 跨回调生命周期：withCurrent

但客户端很快会撞上 `withSpan` 覆盖不了的场景：**页面的打开和关闭分属两个不同的回调，没法塞进同一个闭包里。**

如果页面从打开到关闭整个存续期间都把自己的 Span 挂在 `TraceScope.current` 上，这期间发生的任何无关任务都会被误归到这个页面下。更合理的做法是把 Span 的**开始、临时绑定、结束**三个动作显式拆开，交给页面生命周期自己掌管：

```swift
final class OrderDetailsScreen {
    private let tracer: any Tracer
    private let page: any Span
    let close: () -> Void

    // 1. 页面打开时：手动 startSpan，不长期占用 TraceScope.current
    init(tracer: some Tracer) {
        let page = tracer.startSpan("Order details", ofKind: .internal, parent: TraceScope.current)
        self.tracer = tracer
        self.page = page
        // 3. 把具体的 (tracer, page) 配对捕获进结束闭包，等页面关闭时显式调用 close()
        close = { tracer.endSpan(page, throwing: nil) }
    }

    // 2. 页面内触发操作时：用 withCurrent 临时绑定上下文，退出即恢复
    func refresh(load: () async throws -> Void) async throws {
        try await page.withCurrent {
            try await tracer.withSpan("GET /orders/{id}", ofKind: .client) { _ in
                try await load()
            }
        }
    }
}
```

把具体的 `tracer` 与它创建的 `span` 一起捕获在 `close` 闭包里，既兑现了“谁启动、谁负责结束”，也能让 `OrderDetailsScreen` 本身保持非泛型，不受 `Tracer` 关联类型的影响。注意这里已经直接用到了 `Tracer` 的 `startSpan` 与 `endSpan`——而这正好引出 Tracing 和 Logging 在架构上最本质的区别。

### Logging ≠ Tracing

刚写完 Log 再来看 Trace，很容易顺着惯性想：既然 Log 只要把扩展挂在末端的 `LogExporter` 就能接任何后端，那 Trace 是不是也在 Span 结束时扔给一个 `SpanExporter` 就够了？

真去对照 OpenTelemetry、Datadog 这类外部 SDK 时就会发现，**这条路走不通**。如果底层 SDK 需要自己创建活跃 Span、自己分配 Span ID，等操作结束再把快照交给 `SpanExporter` 早就晚了——子请求在执行过程中早就把原来的 ID 发到下游去了。

这是 Log 和 Trace 在扩展模型上最本质的区别：**Log 的扩展点在出口，而 Trace 的 `Tracer` 本身就必须是协议**，把接入时机提前到创建 Span 的那一刻：

```swift
public protocol Tracer: Sendable {
    associatedtype Span: Telescopium.Span

    func startSpan(
        _ name: String,
        category: TelemetryCategory?,
        ofKind kind: SpanKind,
        parent: SpanContext?
    ) -> Span

    func endSpan(_ span: Span, throwing error: (any Error)?)
}
```

而在默认内置实现里，则需要把**活着的 Span 对象**和**结束后的值快照**彻底分开：
- 运行期间，多个持有者共享同一个活跃 `Span` 对象，可以随时往里追加 metadata 或事件；
- 首次结束时，在锁内取走记录状态（保证并发结束只会交付一次），随后在锁外生成不可变的 `SpanRecord` 快照，再同步交给与 Log 对称的 `SpanExporter`；
- 时间记录上区分两套时钟：墙钟起止时间（`startTime` / `endTime`）用来和其他事件对齐，连续时钟算出的 `duration` 则保证即使系统校时，耗时依然准确。

### 补完采样

去年介绍 `traceparent` 时，我只带过一句最后的 `trace-flags` 是采样标记（`01` 表示采样），当时并没有想清楚这个决定究竟该由谁、在什么时候做出。

答案其实就在 `Tracer` 的创建入口里：**采样不是等结束导出时再随机丢弃，而是在进入根 Span 之前决定一次。** 把策略抽象成 `TraceSampler` 协议之后，宿主既可以按 `traceId` 做确定性比例采样，也可以直接基于前面统一好的 `TelemetryCategory` 组装整张采样表：

```swift
public protocol TraceSampler: Sendable {
    func shouldSample(_ root: RootSamplingContext) -> Bool
}

let sampler = CategorySampler(
    overrides: [.playback: PlaybackSampler()], // 例如跳过心跳、对关键请求提高采样
    fallback: ProbabilitySampler(0.01)
)
Trace.register(tracer: TelescopiumTracer(exporter: exporter, rootSampler: sampler))
```

一旦根 Span 敲定了采样位，整条链路的行为就非常干净：所有子 Span 无论切换成什么分类，都无条件继承父级的 `traceId`、`flags` 和 `tracestate`；未采中的 Span 直接跳过本地记录状态的分配，但依然完整保留上下文，不耽误日志关联和上下文传递。

### 给 `OSSignposter` 一个更好的去处

最后正好接住前面给 `OSSignposter` 留下的伏笔。`SpanExporter` 拿到的是操作结束后的快照，已经错过了在 Instruments 里标记起点的时机；而用装饰器包一层 `Tracer`，就能同时观察 `startSpan` 和 `endSpan`：

```swift
// 启动时装饰 Tracer，同时观察 startSpan 与 endSpan
let signposter = OSSignposter(subsystem: "com.example.shop", category: .pointsOfInterest)
Trace.register(tracer: tracer.signposted(by: signposter))

// 装饰器核心：开始时打区间起点，首次结束时收口区间并转发给底层 Tracer
func startSpan(...) -> Span {
    let span = base.startSpan(...)
    guard signposter.isEnabled else { return Span(base: span, interval: nil) }
    let interval = signposter.beginInterval("Span", id: signposter.makeSignpostID(), "\(name, privacy: .public)")
    return Span(base: span, interval: interval)
}

func endSpan(_ span: Span, throwing error: (any Error)?) {
    guard span.claimEnd() else { return }
    if let interval = span.interval { signposter.endInterval("Span", interval) }
    base.endSpan(span.base, throwing: error)
}
```

业务只写一份 `withSpan`，线上遥测采集和本地 Instruments 看到的直接是同一套耗时区间——而且即便线上根采样没有采中这条 Span，本地 Instruments 依然能看到它的完整耗时。

把上面这些角色拼回同一张图，就能一眼看出它和日志管线的本质不同——**Trace 不是线性流转的管道，而是包裹在操作外围的作用域与生命周期**：

<figure style="margin-inline: 0;">
  <img src="/images/telemetry-trace-scope.svg" width="980" height="376" alt="withSpan 的作用域与生命周期：Tracer.startSpan 创建 Span，可配置根采样和 Signpost；闭包显式接收 Span，TraceScope.current 向下游传递 SpanContext；闭包结束后，Tracer.endSpan 关闭已开启的 Signpost 区间，并将记录快照交给 SpanExporter。" style="width: 100%; max-width: 100%; box-shadow: none; border-radius: 0;" />
  <figcaption>withSpan 创建 Span 并绑定上下文，闭包退出后结束 Span。withCurrent 只临时绑定上下文。</figcaption>
</figure>

到这里，单次操作的起点、终点与层级耗时都齐了；但业务里还有很多只关心“发生了多少次”或“当前水位是多少”的轻量信号，并不值得每次都开一根 Span——这就轮到第三支柱 `Metrics` 出场了。

## 边缘化的 Metrics

聊完 Logs 和 Traces，第三支柱 Metrics 反而是最需要做减法的一块。

调研 OpenTelemetry、`swift-metrics` 等方案之后，一个很直观的感受是：**传统 Metrics 体系本质上是为服务端长驻进程设计的。** 服务端需要扛高并发、按固定周期拉取数据，所以才会有本地分桶聚合的 `Histogram`、异步回调的 `Observable` 仪器；但客户端随时可能被系统杀掉，没有稳定的抓取周期，单次操作耗时也已经有 `Span` 和 `Signpost` 兜着（至于全量请求的耗时分布，更适合交给独立统计，而不必硬塞进客户端本地分桶）。把服务端那套同名概念直接搬进 App，不仅大半用不上，反而徒增心智和开销。

所以这里刻意做得非常克制，只留下客户端真正用得上的两样事实：
- **`Counter`**：统计事件发生了多少次（如重试次数、缓存命中、解码失败）；
- **`Gauge`**：上报某一刻的瞬时读数（如当前缓冲水位、队列长度）。

既然仪器本身已经够薄，就顺手借 Swift 的类型系统做了一点辨识度——**前台强类型、后台统一擦除**。业务可以通过 `UnitMetricValue` 把单位直接绑到类型上，编译器会保证单位不会传错或重复声明；而落到底层 `MetricRecord` 时，所有读数统一擦除为 `MetricNumber`（`.int(Int64)` / `.double(Double)`），数值类型可以直接映射到 OTLP 的数据模型：

```swift
struct BufferSeconds: UnitMetricValue {
    static let unit = "s"
    let seconds: Double
    var metricNumber: MetricNumber { .double(seconds) }
}

let retries = Counter("retries", category: .playback)
let buffer = Gauge<BufferSeconds>("buffer", category: .playback)

retries.increment(metadata: ["reason": "timeout"])
buffer.record(BufferSeconds(seconds: 2.5))
```

注册与生命周期同样沿用前面的统一约定：业务侧提前声明 `Counter` 和 `Gauge`，记录时优先使用显式注入的 recorder，缺省跟随 App 通过 `Metric.register(recorder:)` 注册的全局出口，未注册时静默丢弃。

## 代码之外

走完三条支柱再回头看，这次设计其实在做同一件事——**划清边界**。底座只留共用的纯值与极简注册表，`Log` 守住捕获、加工与分发，`Trace` 用作用域和生命周期接住异步与 Instruments，`Metric` 保持客户端该有的克制。至于持久化、上传队列、鉴权、第三方后端 SDK，或是把 Log 与 Trace 粘在一起的可选胶水，只要核心协议足够干净，怎么扩展本来就不是难题。

这一整套面向 Apple 平台的原生遥测设计，最终落成了开源库 **[Telescopium](https://github.com/Weixi779/Telescopium)**（Swift 6.2+、零运行时第三方依赖）。后续也可能会补充一些基础的第三方 SDK 接入能力方便扩展。

一年前的我，向未来的自己抛出了问题；这一次我把它们一一答完，却没能给再下一年新的标题。

## 参考链接

- [apple/swift-log](https://github.com/apple/swift-log) —— Logger API、惰性求值、Metadata 与 Handler 组合
- [apple/swift-distributed-tracing](https://github.com/apple/swift-distributed-tracing) —— Span 协议、`@TaskLocal` 上下文传播与内存 Tracer
- [apple/swift-metrics](https://github.com/apple/swift-metrics) —— 指标仪器与后端生命周期参考
- [open-telemetry/opentelemetry-specification](https://github.com/open-telemetry/opentelemetry-specification) —— OpenTelemetry 数据模型与 API/SDK 规范
- [open-telemetry/opentelemetry-swift](https://github.com/open-telemetry/opentelemetry-swift) —— OTel Swift 侧三支柱与 Exporter 实现
- [W3C Trace Context](https://www.w3.org/TR/trace-context/) —— `traceparent` 与 `tracestate` 跨进程传播标准
- [DataDog/dd-sdk-ios](https://github.com/DataDog/dd-sdk-ios) —— 客户端 RUM 会话、视图、资源与链路关联
- [getsentry/sentry-cocoa](https://github.com/getsentry/sentry-cocoa) —— 事件、面包屑、Scope/Context 与错误快照
- [CocoaLumberjack/CocoaLumberjack](https://github.com/CocoaLumberjack/CocoaLumberjack) —— 多出口日志、异步分发与文件滚动策略
- [kean/Pulse](https://github.com/kean/Pulse) —— 客户端诊断、持久化与导出参考
