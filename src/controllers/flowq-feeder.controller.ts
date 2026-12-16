import { before, GET, POST, route } from "awilix-express";
import type { Request, Response } from "express";
import { z } from "zod";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { AppConstants } from "@/server.constants";
import { FlowqFeederService } from "@/services/flowq/flowq-feeder.service";
import { FlowqConnectionError } from "@/services/flowq/flowq-dashboard.client";
import { demoUserNotAllowed } from "@/middleware/demo.middleware";

const loginSchema = z
  .object({
    email: z.string().trim().email().max(320).toLowerCase(),
    password: z.string().min(1).max(1024),
  })
  .strict();

@route(AppConstants.apiRoute + "/flowq-feeder")
@before([authenticate()])
export class FlowqFeederController {
  constructor(private readonly flowqFeederService: FlowqFeederService) {}
  @GET()
  @route("/status")
  @before([authorizeRoles([ROLES.ADMIN])])
  async status(_req: Request, res: Response): Promise<void> {
    res.send(this.flowqFeederService.status());
  }

  @GET()
  @route("/printer-status")
  async printerStatus(_req: Request, res: Response): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.send(this.flowqFeederService.printerStatus());
  }

  @POST()
  @route("/auth/login")
  @before([authorizeRoles([ROLES.ADMIN]), demoUserNotAllowed])
  async login(req: Request, res: Response): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).send({ message: "Enter a valid FlowQ email and password." });
      return;
    }
    try {
      await this.flowqFeederService.login(parsed.data.email, parsed.data.password);
      res.send(this.flowqFeederService.status());
    } catch (error) {
      const safe = error instanceof FlowqConnectionError ? error : new FlowqConnectionError("connection");
      const status =
        safe.code === "authentication"
          ? 424
          : safe.code === "rate_limit"
            ? 429
            : ["busy", "configuration", "identity_mismatch"].includes(safe.code)
              ? 409
              : 502;
      res.status(status).send({ message: safe.message, code: safe.code });
    }
  }
}
