export class EventHub {
  constructor() {
    this.clients = new Set();
    this.heartbeat = setInterval(() => {
      for (const response of this.clients) {
        response.write(": keep-alive\n\n");
      }
    }, 25_000);
    this.heartbeat.unref?.();
  }

  attach(request, response) {
    response.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();
    response.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    this.clients.add(response);

    request.on("close", () => {
      this.clients.delete(response);
    });
  }

  emit(event, payload) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const response of this.clients) response.write(frame);
  }

  close() {
    clearInterval(this.heartbeat);
    for (const response of this.clients) response.end();
    this.clients.clear();
  }
}
