import { expect, it } from "vitest";
import {
  admissionOrigins,
  createAdmissionServer,
} from "../../server/remote/service";

it("requires explicit enabling, exact safe browser origins, and a standalone host password", () => {
  expect(() => createAdmissionServer({})).toThrow("disabled");
  for (const value of [
    undefined,
    "not-json",
    "[]",
    '["*"]',
    '["http://public.example"]',
    '["https://example.com/path"]',
    '["https://example.com/"]',
    '["https://user:secret@example.com"]',
  ])
    expect(() => admissionOrigins(value)).toThrow();
  expect([
    ...admissionOrigins(
      '["https://cinecove.example","http://127.0.0.1:5198"]',
    ),
  ]).toEqual(["https://cinecove.example", "http://127.0.0.1:5198"]);
  expect(() =>
    createAdmissionServer({
      CINECOVE_REMOTE_SHARING_ENABLED: "true",
      CINECOVE_ADMISSION_ORIGINS: '["https://cinecove.example"]',
    }),
  ).toThrow("HOST_PASSWORD");
});
