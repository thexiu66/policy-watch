export class MonitorCoordinator {
  constructor(monitors) {
    this.monitors = new Map(
      monitors.map((monitor) => [monitor.provider, monitor]),
    );
  }

  get(provider) {
    return this.monitors.get(provider);
  }

  async start(options = {}) {
    await Promise.allSettled(
      [...this.monitors.values()].map((monitor) => monitor.start(options)),
    );
  }

  async stop() {
    await Promise.allSettled(
      [...this.monitors.values()].map((monitor) => monitor.stop()),
    );
  }

  async stopProvider(provider, accountId = null) {
    await this.monitors.get(provider)?.stop(accountId);
  }

  async reschedule(options = {}) {
    await Promise.allSettled(
      [...this.monitors.values()].map((monitor) => monitor.reschedule(options)),
    );
  }

  async resumeAfterAuth(provider, accountId = null) {
    const monitor = this.monitors.get(provider);
    if (!monitor) throw new Error(`Unknown monitor provider: ${provider}`);
    await monitor.resumeAfterAuth(accountId);
  }

  async checkNow(options = {}) {
    const active = [...this.monitors.values()].filter((monitor) =>
      monitor.isConnected(),
    );
    if (!active.length) {
      const error = new Error("请先连接 Gmail、QQ 或网易邮箱。");
      error.code = "NO_MAILBOX_CONNECTED";
      throw error;
    }

    const settled = await Promise.allSettled(
      active.map((monitor) => monitor.checkNow(options)),
    );
    const providers = {};
    const newAlerts = [];
    const failures = [];

    settled.forEach((result, index) => {
      const provider = active[index].provider;
      if (result.status === "fulfilled") {
        providers[provider] = {
          ok: true,
          skipped: Boolean(result.value.skipped),
          newAlerts: result.value.newAlerts?.length ?? 0,
        };
        newAlerts.push(...(result.value.newAlerts ?? []));
      } else {
        const error = result.reason;
        providers[provider] = {
          ok: false,
          error: String(error?.message || "邮箱检查失败。"),
        };
        failures.push({ provider, error });
      }
    });

    if (failures.length === active.length) {
      const error = new Error(
        failures.length === 1
          ? failures[0].error?.message || "邮箱检查失败。"
          : "所有已连接邮箱本次检查均失败，请查看运行记录。",
      );
      error.code = failures[0].error?.code || "MAILBOX_CHECK_FAILED";
      throw error;
    }

    return {
      skipped: settled.every(
        (result) => result.status === "fulfilled" && result.value.skipped,
      ),
      newAlerts,
      providers,
      partialFailure: failures.length > 0,
    };
  }
}
