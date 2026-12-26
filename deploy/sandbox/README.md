# 可选的隔离执行服务

适用于使用 systemd 和 Docker 的 Linux x86-64，要求 glibc、宿主可信的独立 Node.js 24 二进制和非 root 插件账号。只想运行主插件时可以跳过此服务。

管理员在本目录执行 `sudo python3 install.py <插件服务的数字UID> <可信Node二进制的绝对路径>`。首次安装会用本机二进制及其依赖建立本地镜像，并启用 `dsh-sandbox.socket`。脚本拒绝覆盖已有服务。检查 `systemctl is-active dsh-sandbox.socket`，再在插件里查看工作区健康状态。

执行器每次创建独立容器，以无特权用户运行 JavaScript。容器没有外部网络、宿主挂载或 Docker 套接字。工作区是临时文件系统，限制为 192 MiB 内存、0.6 个 CPU、32 个进程及有限执行时间和输出。不要把宿主配置或凭据放进工作区。

从旧版升级时，若执行器在标准错误中报告 Docker 配置文件访问被拒绝，自动修复会保留原稿。可用 `sudo systemctl edit dsh-sandbox@.service` 增加以下配置，保存后执行 `sudo systemctl daemon-reload`。下一次请求会使用独立的临时目录，工作进程退出后由 systemd 清理。保留 `ProtectHome=yes`，无需打开用户目录权限。回滚时仅移除新增的三项并重新加载服务配置。

```ini
[Service]
RuntimeDirectory=dsh-sandbox-client-%i
RuntimeDirectoryMode=0700
Environment=DOCKER_CONFIG=/run/dsh-sandbox-client-%i
```

自动修复仅适用于工作区脚本。常见错误先尝试本地修正，符合条件时可能把短脚本和报错发给配置的模型。不能保证识别所有敏感内容。只有试运行成功且原文件未变化才保存，保留上一版。不会改动插件代码、账号配置或系统服务。

停用时执行 `sudo systemctl disable --now dsh-sandbox.socket`。可给插件进程设置 `DSH_COMPANION_SANDBOX=off` 并重启插件。
