import { before, GET, POST, route } from "awilix-express";
import type { Request, Response } from "express";
import { AppConstants } from "@/server.constants";
import { authenticate } from "@/middleware/authenticate";
import { ChangeLogService } from "@/services/change-log/change-log.service";
import { AuthenticationError } from "@/exceptions/runtime.exceptions";
import { validateInput } from "@/handlers/validators";
import { z } from "zod";

const readSchema = z
  .object({
    entryIds: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,99}$/))
      .max(200)
      .refine((ids) => new Set(ids).size === ids.length, "Entry IDs must be unique."),
  })
  .strict();

@route(AppConstants.apiRoute + "/change-log")
@before([authenticate()])
export class ChangeLogController {
  constructor(private readonly changeLogService: ChangeLogService) {}

  @GET()
  @route("")
  async list(req: Request, res: Response): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.send(await this.changeLogService.history(this.reader(req)));
  }

  @POST()
  @route("/read")
  async markRead(req: Request, res: Response): Promise<void> {
    const { entryIds } = await validateInput(req.body, readSchema);
    res.setHeader("Cache-Control", "no-store");
    res.send(await this.changeLogService.markRead(entryIds, this.reader(req)));
  }

  private reader(req: Request): string {
    if (!req.user) return "local";
    if (req.user.isApiKey && /^api-key:[1-9]\d{0,15}$/.test(req.user.username)) return req.user.username;
    if (!req.user.isApiKey && Number.isSafeInteger(req.user.id) && req.user.id > 0) return `user:${req.user.id}`;
    throw new AuthenticationError("A valid authenticated change-log reader is required.");
  }
}
