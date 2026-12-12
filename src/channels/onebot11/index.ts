/**
 * OneBot 11 通道（QQ）。
 *
 * ## ⚠️ 架构说明：这一段按设计不该长期留在这里
 *
 * 用户的分层要求是：
 *
 * > 接入平台交给其他插件啊，之前不是说过吗，只留平台栏提示接入状态和账号信息，
 * > 接入的实现交给独立插件比如Snowluma
 *
 * 也就是说 **`src/channels/onebot11/` 这一整块（协议解析、WS 传输、outbox、
 * 媒体发送、去重）最终都该搬进独立插件**，陪伴插件只保留：
 *
 * ```
 * platform/registry.ts        显示接没接上、是谁
 * channels/<平台>/profile-source   读账号资料
 * channels/<平台>/capabilities     能力表
 * ```
 *
 * ## 为什么现在还在这里
 *
 * 它是**历史遗留**：这套代码先于上述分层要求写就，而且 QQ 链路已经在 NAS 上
 * 跑通、用户正在实测。在没有任何回归保护的情况下搬走 40KB 传输层，
 * 风险远大于收益 —— 所以这一轮只做两件事：
 *
 * ```
 * ① B 站那条**我新加的**协议实现已经删掉了（它还没人依赖，删了零风险）
 * ② 这里如实标注，不假装它符合分层
 * ```
 *
 * 等 QQ 链路稳定、有 e2e 测试守门之后，这一块应该整体迁出。
 */

/**
 * OneBot v11 通道层公开出口。
 *
 * 分层（自下而上，依赖方向单向）：
 * 1. `transport/` —— 纯传输：WS 客户端（WS-IN）、WS 服务端（WS-OUT）、HTTP action、退避、心跳、
 *    尺寸上限、action 结果登记。**不含任何业务消息模型**。
 * 2. `endpoint-config` / `endpoint-registry` / `endpoint-context` —— 端点配置归一化、反查与运行时上下文。
 * 3. `segment` / `event-parser` —— 消息段三段并存与事件信封解析（唯一事件生产入口）。
 * 4. `dedupe` / `queue` —— 幂等去重与会话内有序队列（防抖合批）。
 * 5. `outbox` / `outbox-store` —— 出站意图、五态回执与跨重启持久化。
 *
 * 上层（NapCat / SnowLuma 适配器、ChannelProvider 实现）从这里取，不直接 import 内部文件。
 * 注意：`src/contracts/` 只读引用，任何契约变更都要走 dev-contracts。
 */

export * from './transport/transport.ts';
export * from './endpoint-context.ts';
export * from './endpoint-config.ts';
export * from './endpoint-registry.ts';
export * from './raw-types.ts';
export * from './segment.ts';
export * from './event-parser.ts';
export * from './dedupe.ts';
export * from './queue.ts';
export * from './outbox.ts';
export * from './outbox-store.ts';
