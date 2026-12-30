/**
 * Order model middleware feeding Email Marketing triggers
 * (utils/emailTriggerEngine.js). One place that sees every order create and
 * every tags / order_status change made through Mongoose: POS create, Shopify /
 * WooCommerce / Daraz import, webhooks, OMS tag checks, courier sync.
 *
 * Costs nothing while no company has an enabled order trigger (cached check).
 * Never throws into the write: all trigger work runs later, errors are logged.
 * Native Order.collection.* writes are not seen (none of them change tags or
 * order_status today).
 */
const WATCHED = ["tags", "order_status"];
const MAX_ROWS = 500;

function engine() {
  return require("./emailTriggerEngine");
}

function warn(label, err) {
  console.error("[email-trigger] hook", label, String(err?.message || err));
}

/** Does this update touch tags or order_status? Pipelines count as yes. */
function touchesWatched(update) {
  if (!update) return false;
  if (Array.isArray(update)) return true;
  return Object.entries(update).some(([key, value]) => {
    if (key.startsWith("$")) {
      return value && typeof value === "object" && Object.keys(value).some((f) => WATCHED.includes(f.split(".")[0]));
    }
    return WATCHED.includes(key.split(".")[0]);
  });
}

function attachOrderHooks(schema) {
  schema.pre("save", async function emailTriggerPreSave() {
    try {
      this.$locals.emailTriggerNew = this.isNew;
      if (this.isNew || !(this.isModified("tags") || this.isModified("order_status"))) return;
      if (!(await engine().companyHasOrderTriggers(this.company_id))) return;
      this.$locals.emailTriggerPrev = await this.constructor
        .findOne({ _id: this._id })
        .select("_id company_id tags order_status")
        .session(this.$session() || null)
        .lean();
    } catch (err) {
      warn("pre save", err);
    }
  });

  schema.post("save", function emailTriggerPostSave(doc) {
    try {
      if (doc.$locals?.emailTriggerNew) engine().onOrderCreated(doc._id);
      else if (doc.$locals?.emailTriggerPrev) engine().onOrdersChanged([doc.$locals.emailTriggerPrev]);
      if (doc.$locals) {
        doc.$locals.emailTriggerNew = false;
        doc.$locals.emailTriggerPrev = null;
      }
    } catch (err) {
      warn("post save", err);
    }
  });

  schema.pre(["updateOne", "updateMany", "findOneAndUpdate"], async function emailTriggerPreUpdate() {
    try {
      if (!touchesWatched(this.getUpdate())) return;
      if (!(await engine().anyOrderTriggers())) return;
      const single = this.op !== "updateMany";
      this._emailTriggerPrev = await this.model
        .find(this.getFilter())
        .select("_id company_id tags order_status")
        .limit(single ? 1 : MAX_ROWS)
        .session(this.getOptions().session || null)
        .lean();
    } catch (err) {
      warn("pre update", err);
    }
  });

  schema.post(["updateOne", "updateMany", "findOneAndUpdate"], function emailTriggerPostUpdate() {
    try {
      if (this._emailTriggerPrev?.length) engine().onOrdersChanged(this._emailTriggerPrev);
      this._emailTriggerPrev = null;
    } catch (err) {
      warn("post update", err);
    }
  });

  // bulkWrite has no per-call context between pre and post, so the deferred
  // comparison (which re-reads the orders later) is scheduled from pre.
  schema.pre("bulkWrite", function emailTriggerPreBulk(next, ops) {
    const Model = this;
    (async () => {
      const filters = (Array.isArray(ops) ? ops : [])
        .map((op) => op?.updateOne || op?.updateMany)
        .filter((op) => op && touchesWatched(op.update))
        .map((op) => op.filter);
      if (!filters.length || !(await engine().anyOrderTriggers())) return;
      const rows = await Model.find({ $or: filters.slice(0, MAX_ROWS) })
        .select("_id company_id tags order_status")
        .limit(MAX_ROWS)
        .lean();
      engine().onOrdersChanged(rows);
    })()
      .catch((err) => warn("pre bulkWrite", err))
      .finally(() => next());
  });
}

module.exports = { attachOrderHooks, touchesWatched };
