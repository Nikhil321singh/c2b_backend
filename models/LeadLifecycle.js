import mongoose from "mongoose";
const { Schema } = mongoose;

const LeadLifecycle = new Schema(
  {
    lead_id: {
      type: Schema.Types.ObjectId,
      unique: true,
      ref: "leads", // This is the name of the other collection
    },
    eventType: {
      type: String,
      required: true,
    },
    userid: {
      type: Schema.Types.ObjectId,
      ref: "users",
      required: true,
    },
    reason: {
      type: String,
      required: true,
    },
    statusHistory: [
      {
        status: {
          type: String,
        },
        reason: {
          type: String,
        },
        changedBy: {
          type: Schema.Types.ObjectId,
          ref: "users",
        },
        changedAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
  },
  { timestamps: true }
);

const leadLifecycle = mongoose.model("leadLifecycle", LeadLifecycle);
export default leadLifecycle;

// eventType: 'orderCreated', // or 'quoteCreated'
