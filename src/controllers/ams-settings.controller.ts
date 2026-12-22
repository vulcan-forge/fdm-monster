import { before, GET, PUT, route } from "awilix-express";
import type { Request, Response } from "express";
import { z } from "zod";
import { ROLES } from "@/constants/authorization.constants";
import { ConflictException } from "@/exceptions/runtime.exceptions";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { demoUserNotAllowed } from "@/middleware/demo.middleware";
import { AppConstants } from "@/server.constants";
import { isConfiguredAmsPrinter } from "@/services/bambu/bambu-ams-scope";
import { amsEditSchema, type AmsEdit } from "@/services/bambu/bambu-ams-settings";
import { BambuMqttAdapter } from "@/services/bambu/bambu-mqtt.adapter";
import { PrinterCache } from "@/state/printer.cache";
import { PrinterSocketStore } from "@/state/printer-socket.store";
import { SettingsStore } from "@/state/settings.store";

@route(AppConstants.apiRoute + "/ams-settings")
@before([authenticate(), authorizeRoles([ROLES.ADMIN, ROLES.OPERATOR])])
export class AmsSettingsController {
  constructor(
    private printerCache: PrinterCache,
    private printerSocketStore: PrinterSocketStore,
    private settingsStore: SettingsStore,
  ) {}

  private async settings(req: Request, res: Response, edit?: AmsEdit) {
    res.setHeader("Cache-Control", "no-store");
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const printer = this.printerCache.getCachedPrinterOrThrow(id);
    const socket = this.printerSocketStore.getPrinterSocket(id);
    if (!(socket instanceof BambuMqttAdapter)) throw new ConflictException("AMS printer is unavailable.");
    const identity = (p: typeof printer) => JSON.stringify([id, p.name, p.username, p.printerURL]);
    const expected = identity(printer);
    const assertTarget = () => {
      const live = this.printerCache.getCachedPrinterOrThrow(id);
      if (
        !this.settingsStore.getServerSettings().experimentalBambuSupport ||
        !live.enabled ||
        !isConfiguredAmsPrinter(live) ||
        identity(live) !== expected ||
        this.printerSocketStore.getPrinterSocket(id) !== socket ||
        socket.printerId !== id ||
        socket.login?.username !== live.username ||
        socket.login.printerURL !== live.printerURL
      )
        throw new ConflictException("Reconnect the configured B9, B10 or B11 printer and refresh.");
    };
    const result = await socket.configureAms(expected, assertTarget, edit);
    assertTarget();
    res.send({ ...result, name: printer.name });
  }

  @GET()
  @route("/:id")
  async read(req: Request, res: Response) {
    await this.settings(req, res);
  }

  @PUT()
  @route("/:id")
  @before([demoUserNotAllowed])
  async save(req: Request, res: Response) {
    await this.settings(req, res, amsEditSchema.parse(req.body));
  }
}
