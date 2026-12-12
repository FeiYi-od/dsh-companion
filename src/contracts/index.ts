/**
 * 公共契约 · 统一出口（唯一依赖源，M0-B 冻结）
 *
 * 作用域：其余四个模块（通道 / 人设生活 / 记忆面板 / 安全）**只能**从 `src/contracts/`
 * 导入类型，不得各自定义同名形状，也不得从这里导入任何实现。
 *
 * 依赖方向（`docs/architecture.md` §2，硬约束）：
 * - `src/contracts/**` 不导入任何 `@deepseek-ai/*`（宿主 SDK）——本文件零运行时依赖；
 * - `src/core/**` 与 `src/channels/**` 可以导入 `src/contracts/**`，反向不允许；
 * - 只有 `src/host/dsh/**` 与 `src/index.ts` 可以导入宿主 SDK。
 *
 * 稳定性：`docs/architecture.md` §6 的冻结清单里标为 stable 的类型，任何字段改名都算破坏性
 * 变更；标为 provisional 的（目前只有 `LifeEventRef`）允许加字段，不容许改已有字段名。
 */
export * from './common.ts'
export * from './identity.ts'
export * from './endpoints.ts'
export * from './events.ts'
export * from './life-events.ts'
export * from './capabilities.ts'
export * from './native-sticker.ts'
export * from './workspace-storage.ts'
export * from './providers/index.ts'
