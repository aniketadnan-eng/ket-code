// KetCode — Stateful task-list engine for multi-step execution.
const VALID_STATUS = new Set(["pending", "in_progress", "done", "blocked"]);

class TaskList {
  constructor() {
    this.items = [];
  }

  setPlan(items = []) {
    if (!Array.isArray(items)) return this.items;
    this.items = items.map((it, idx) => ({
      id: String(it?.id ?? idx + 1),
      title: String(it?.title ?? `Step ${idx + 1}`).slice(0, 120),
      status: VALID_STATUS.has(it?.status) ? it.status : "pending",
      ...(it?.note ? { note: String(it.note).slice(0, 200) } : {}),
      ...(it?.needsFrontier ? { needsFrontier: true } : {}),
    }));
    return this.items;
  }

  updateTask(id, status, note) {
    const key = String(id ?? "");
    const item = this.items.find((it) => it.id === key);
    if (!item) return null;
    if (VALID_STATUS.has(status)) item.status = status;
    if (note !== undefined) {
      if (note) item.note = String(note).slice(0, 200);
      else delete item.note;
    }
    return item;
  }

  clear() {
    this.items = [];
  }

  getSummary() {
    const counts = { total: this.items.length, pending: 0, in_progress: 0, done: 0, blocked: 0 };
    for (const it of this.items) counts[it.status] = (counts[it.status] || 0) + 1;
    return { ...counts, items: this.items.map((it) => ({ ...it })) };
  }

  hasUnfinished() {
    return this.items.some((it) => it.status === "pending" || it.status === "in_progress");
  }

  formatForContext() {
    if (!this.items.length) return "";
    const icon = { pending: "[ ]", in_progress: "[~]", done: "[x]", blocked: "[!]" };
    const lines = ["ACTIVE TASK PLAN:"];
    const shown = this.items.slice(0, 10);
    for (const it of shown) {
      const note = it.note ? ` (${it.note})` : "";
      lines.push(`- ${icon[it.status] || "[ ]"} #${it.id} ${it.title}${note}`);
    }
    if (this.items.length > 10) lines.push(`- ... (+${this.items.length - 10} more)`);
    return lines.join("\n");
  }
}

function createTaskList() {
  return new TaskList();
}

module.exports = { TaskList, createTaskList, VALID_STATUS };
