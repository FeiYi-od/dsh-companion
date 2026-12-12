/**
 * 安全模块统一出口（M1-D，§06）
 *
 * 覆盖五件事，按"能挡住真实事故"排序：
 * 1. 工具面收敛与参数授权 —— `context/` 打标 + `authorization/` 白名单与 `guard`；
 * 2. 出站检查 —— `egress/`（目标来自可信绑定，跨会话直接拒）；
 * 3. 管理操作分流 —— `authorization/admin.ts`（人格/权限/账号/白名单/重置只走鉴权入口）；
 * 4. 记忆防污染 —— `memory-quarantine/`（候选不得变成规则）；
 * 5. 审计与脱敏 —— `audit/`（凭据脱敏、路径边界、不落聊天全文）。
 *
 * 依赖方向：本层可 import `src/contracts/**` 与 Node 内置模块；**不** import 任何
 * `@deepseek-ai/*`（宿主接线在 `src/host/dsh/**`，见 `docs/architecture.md` R3）。
 */
export * from './audit/index.ts'
export * from './authorization/index.ts'
export * from './context/index.ts'
export * from './egress/index.ts'
export * from './memory-quarantine/index.ts'
