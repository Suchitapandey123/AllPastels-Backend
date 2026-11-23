import mongoose from "mongoose";

const TOPICS = [
  "Sizing & fit",
  "An existing order",
  "Returns & exchanges",
  "Gifting",
  "Wholesale",
  "Something else",
] as const;

const contactMessageSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      maxlength: 254,
    },
    orderNumber: {
      type: String,
      default: null,
    },
    topic: {
      type: String,
      required: true,
      enum: TOPICS,
    },
    message: {
      type: String,
      required: true,
      maxlength: 2000,
    },
    status: {
      type: String,
      enum: ["new", "replied", "closed"],
      default: "new",
    },
    ip: {
      type: String,
      default: null,
    },
    adminNote: {
      type: String,
      default: "",
      maxlength: 2000,
    },
    repliedAt: {
      type: Date,
      default: null,
    },
    closedAt: {
      type: Date,
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

contactMessageSchema.index({ createdAt: -1 });
contactMessageSchema.index({ email: 1 });
contactMessageSchema.index({ status: 1, createdAt: -1 });

const ContactMessage = mongoose.model("ContactMessage", contactMessageSchema);

export = Object.assign(ContactMessage, { TOPICS });
