import { setupTestApp } from "../test-server";
import { createTestPrinter } from "./test-data/create-printer";
import { AppConstants } from "@/server.constants";

describe("AMS settings routes", () => {
  it("refuses both reads and writes on an ordinary printer", async () => {
    const { request } = await setupTestApp(true);
    const printer = await createTestPrinter(request);
    const url = `${AppConstants.apiRoute}/ams-settings/${printer.id}`;
    await request.get(url).expect("Cache-Control", "no-store").expect(409);
    await request
      .put(url)
      .send({ slots: [], revision: "a".repeat(64), autoRefill: true })
      .expect(409);
  });
});
