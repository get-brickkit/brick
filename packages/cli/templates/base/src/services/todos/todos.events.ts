import { Schema } from "effect";

// The events the todos service emits, with the schema of each payload.
export const todoEvents = {
  completed: Schema.Struct({ id: Schema.String, title: Schema.String }),
};
