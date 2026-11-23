import mongoose from "mongoose";
import { getEnv } from "../config/env";
import User = require("../models/User");

async function main(): Promise<void> {
  const env = getEnv();
  const uri = env.MONGODB_URI;
  if (!uri) {
    throw new Error("MONGODB_URI is required");
  }
  await mongoose.connect(uri);

  const collection = mongoose.connection.collection("users");
  const indexes = await collection.indexes();
  if (indexes.some((idx) => idx.name === "email_1")) {
    await collection.dropIndex("email_1");
  }

  await User.updateMany({ authProviders: { $exists: false } }, { $set: { authProviders: ["password"] } });

  await User.syncIndexes();

  const finalIndexes = await collection.indexes();
  console.log(finalIndexes.map((idx) => idx.name));

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err && (err as { message?: string }).message ? (err as { message?: string }).message : err);
  process.exit(1);
});
