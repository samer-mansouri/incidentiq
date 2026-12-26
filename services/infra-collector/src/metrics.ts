export interface CollectorMetricsSnapshot {
  queueDepth: number;
  delivered: number;
  dropped: number;
  deduplicated: number;
  deliveryErrors: number;
  adapterEvents: Record<string, number>;
  adapterErrors: Record<string, number>;
}

export class CollectorMetrics {
  queueDepth = 0;
  delivered = 0;
  dropped = 0;
  deduplicated = 0;
  deliveryErrors = 0;
  private readonly adapterEvents = new Map<string, number>();
  private readonly adapterErrors = new Map<string, number>();

  recordAdapterEvents(adapter: string, count: number): void {
    if (count <= 0) {
      return;
    }
    this.adapterEvents.set(adapter, (this.adapterEvents.get(adapter) ?? 0) + count);
  }

  recordAdapterError(adapter: string): void {
    this.adapterErrors.set(adapter, (this.adapterErrors.get(adapter) ?? 0) + 1);
  }

  snapshot(): CollectorMetricsSnapshot {
    return {
      queueDepth: this.queueDepth,
      delivered: this.delivered,
      dropped: this.dropped,
      deduplicated: this.deduplicated,
      deliveryErrors: this.deliveryErrors,
      adapterEvents: Object.fromEntries(this.adapterEvents),
      adapterErrors: Object.fromEntries(this.adapterErrors),
    };
  }

  toPrometheus(): string {
    const lines: string[] = [
      '# HELP infra_collector_queue_depth Current number of queued infrastructure events and deployment records.',
      '# TYPE infra_collector_queue_depth gauge',
      `infra_collector_queue_depth ${this.queueDepth}`,
      '# HELP infra_collector_delivered_total Total infrastructure events and deployment records delivered.',
      '# TYPE infra_collector_delivered_total counter',
      `infra_collector_delivered_total ${this.delivered}`,
      '# HELP infra_collector_dropped_total Total items dropped due to queue overflow or permanent delivery failure.',
      '# TYPE infra_collector_dropped_total counter',
      `infra_collector_dropped_total ${this.dropped}`,
      '# HELP infra_collector_deduplicated_total Total events deduplicated within the local window.',
      '# TYPE infra_collector_deduplicated_total counter',
      `infra_collector_deduplicated_total ${this.deduplicated}`,
      '# HELP infra_collector_delivery_errors_total Total failed delivery attempts.',
      '# TYPE infra_collector_delivery_errors_total counter',
      `infra_collector_delivery_errors_total ${this.deliveryErrors}`,
      '# HELP infra_collector_adapter_events_total Total normalized items emitted per adapter.',
      '# TYPE infra_collector_adapter_events_total counter',
    ];

    for (const [adapter, count] of [...this.adapterEvents.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      lines.push(`infra_collector_adapter_events_total{adapter="${escapeLabel(adapter)}"} ${count}`);
    }

    lines.push(
      '# HELP infra_collector_adapter_errors_total Total normalization or polling errors per adapter.',
      '# TYPE infra_collector_adapter_errors_total counter',
    );
    for (const [adapter, count] of [...this.adapterErrors.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      lines.push(`infra_collector_adapter_errors_total{adapter="${escapeLabel(adapter)}"} ${count}`);
    }

    return `${lines.join('\n')}\n`;
  }
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
