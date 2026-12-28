// Four requests to a small shop app on `brick dev`, as its dashboard recorded
// them. The column lists of the SQL are shortened.
export interface RecordedRequest {
  route: string;
  status: number;
  ms: number;
  sent: string;
  steps: readonly {
    kind: "Query" | "Log" | "Check";
    text: string;
    ms?: number;
  }[];
  answer: string;
}

const find = {
  kind: "Query",
  text: 'select … from "orders" where "id" = ?',
  ms: 0.1,
} as const;

export const recorded = {
  order: {
    route: "POST /api/shop/order",
    status: 200,
    ms: 4.6,
    sent: '{ "item": "mug", "quantity": 2 }',
    steps: [
      {
        kind: "Query",
        text: 'insert into "orders" (…) values (?, ?, ?, ?)',
        ms: 0.2,
      },
      { kind: "Log", text: "New order: 2 mug" },
    ],
    answer: '{ "id": "ord_7", "total": 24 }',
  },
  wrong: {
    route: "POST /api/shop/order",
    status: 400,
    ms: 2.1,
    sent: '{ "item": "mug", "quantity": "two" }',
    steps: [{ kind: "Check", text: "/quantity: Expected integer" }],
    answer: "Validation failed for action 'order' input",
  },
  ship: {
    route: "POST /api/shop/ship",
    status: 200,
    ms: 1.7,
    sent: '{ "id": "ord_7" }',
    steps: [
      find,
      {
        kind: "Query",
        text: 'update "orders" set "status" = ? where "id" = ?',
        ms: 0.1,
      },
      { kind: "Log", text: "ord_7 is on its way" },
    ],
    answer: '{ "status": "shipped" }',
  },
  shippedTwice: {
    route: "POST /api/shop/ship",
    status: 409,
    ms: 0.5,
    sent: '{ "id": "ord_7" }',
    steps: [find],
    answer: "Already shipped",
  },
} satisfies Record<string, RecordedRequest>;
