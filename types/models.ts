import type { InferSchemaType } from "mongoose";

export type CounterAttrs = InferSchemaType<(typeof import("../models/Counter"))["schema"]>;
export type SettingAttrs = InferSchemaType<(typeof import("../models/Setting"))["schema"]>;
export type ProductAttrs = InferSchemaType<(typeof import("../models/Product"))["schema"]>;
export type CollectionAttrs = InferSchemaType<(typeof import("../models/Collection"))["schema"]>;
export type CartAttrs = InferSchemaType<(typeof import("../models/Cart"))["schema"]>;
export type UserAttrs = InferSchemaType<(typeof import("../models/User"))["schema"]>;
export type CouponAttrs = InferSchemaType<(typeof import("../models/Coupon"))["schema"]>;
export type OrderAttrs = InferSchemaType<(typeof import("../models/Order"))["schema"]>;
