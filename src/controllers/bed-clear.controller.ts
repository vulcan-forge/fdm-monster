import { before, GET, POST, route } from "awilix-express";
import type { Request, Response } from "express";
import { z } from "zod";
import { AppConstants } from "@/server.constants";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { ParamId } from "@/middleware/param-converter.middleware";
import { demoUserNotAllowed } from "@/middleware/demo.middleware";
import { validateInput } from "@/handlers/validators";
import { BedClearService } from "@/services/bed-clear.service";
import { PrinterCache } from "@/state/printer.cache";

const acknowledgementSchema = z.object({ incidentId: z.string().uuid() }).strict();

@route(AppConstants.apiRoute + "/bed-clear")
@before([authenticate()])
export class BedClearController {
  constructor(
    private readonly bedClearService: BedClearService,
    private readonly printerCache: PrinterCache,
  ) {}

  @GET()
  @route("")
  async list(_req: Request, res: Response): Promise<void> {
    const printers = new Set((await this.printerCache.listCachedPrinters(true)).map((printer) => printer.id));
    res.setHeader("Cache-Control", "no-store");
    res.send({ states: (await this.bedClearService.list()).filter((state) => printers.has(state.printerId)) });
  }

  @POST()
  @route("/:id/acknowledge")
  @before([authorizeRoles([ROLES.ADMIN, ROLES.OPERATOR]), demoUserNotAllowed, ParamId("id")])
  async acknowledge(req: Request, res: Response): Promise<void> {
    const printerId = req.local.id;
    this.printerCache.getCachedPrinterOrThrow(printerId);
    const { incidentId } = await validateInput(req.body, acknowledgementSchema);
    res.setHeader("Cache-Control", "no-store");
    res.send(await this.bedClearService.acknowledge(printerId, incidentId, req.user?.id));
  }
}
