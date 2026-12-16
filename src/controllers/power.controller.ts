import { before, DELETE, GET, PATCH, POST, PUT, route } from "awilix-express";
import type { Request, Response } from "express";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { AppConstants } from "@/server.constants";
import { PowerService } from "@/services/power/power.service";
import { PowerDispatchService } from "@/services/power-dispatch.service";
import { PrinterCache } from "@/state/printer.cache";
import { MulterService } from "@/services/core/multer.service";
import { ConflictException } from "@/exceptions/runtime.exceptions";
import type { PowerAttempt } from "@/services/power/power.types";
import { z } from "zod";
import { demoUserNotAllowed } from "@/middleware/demo.middleware";
import { bambuPrintOptionsSchema } from "@/services/bambu/bambu-print-options";

const publicAttempt = (attempt: PowerAttempt) => ({
  ...attempt,
  jobs: attempt.jobs.map((job) => ({
    printerId: job.printerId,
    fileName: job.fileName,
    ...(job.printOptions ? { printOptions: job.printOptions } : {}),
  })),
});
const printerIdSchema = z.number().int().positive();
const printerSelectionsSchema = z
  .array(z.object({ printerId: printerIdSchema, printOptions: bambuPrintOptionsSchema }).strict())
  .max(100);
const storedFileIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/);
const preparedJobsSchema = z
  .object({
    jobs: z
      .array(
        z
          .object({
            printerId: printerIdSchema,
            path: z.string().min(1).max(1024).optional(),
            jobId: printerIdSchema.optional(),
            fileStorageId: storedFileIdSchema.optional(),
          })
          .strict()
          .refine(
            (job) => [job.path, job.jobId, job.fileStorageId].filter((value) => value !== undefined).length === 1,
            "Choose one source file per printer.",
          ),
      )
      .min(1)
      .max(100),
  })
  .strict();

@route(AppConstants.apiRoute + "/power")
@before([authenticate(), authorizeRoles([ROLES.ADMIN, ROLES.OPERATOR])])
export class PowerController {
  constructor(
    private powerService: PowerService,
    private powerDispatchService: PowerDispatchService,
    private printerCache: PrinterCache,
    private multerService: MulterService,
  ) {}
  private async run<T>(operation: () => T | Promise<T>): Promise<T> {
    await this.powerDispatchService.initialize();
    try {
      return await operation();
    } catch (error) {
      throw new ConflictException((error as Error).message || "Power operation failed.");
    }
  }
  @GET()
  @route("/bed-warmup")
  async bedWarmup(_req: Request, res: Response) {
    res.setHeader("Cache-Control", "no-store");
    res.send(await this.run(() => this.powerDispatchService.sovolBeds.state()));
  }
  @POST()
  @route("/bed-warmup")
  @before([demoUserNotAllowed])
  async startBedWarmup(req: Request, res: Response) {
    const body = z
      .object({ printerIds: z.array(printerIdSchema).min(1).max(12) })
      .strict()
      .parse(req.body);
    res.send(await this.run(() => this.powerDispatchService.sovolBeds.start(body.printerIds)));
  }
  @POST()
  @route("/bed-warmup/:id/cancel")
  @before([demoUserNotAllowed])
  async cancelBedWarmup(req: Request, res: Response) {
    const id = z.string().uuid().parse(req.params.id);
    res.send(await this.run(() => this.powerDispatchService.sovolBeds.cancel(id)));
  }
  @PUT()
  @route("/bed-warmup/printers/:id/rest")
  @before([demoUserNotAllowed])
  async setRestManagement(req: Request, res: Response) {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);
    res.send(await this.run(() => this.powerDispatchService.sovolBeds.preference(id, enabled)));
  }
  @PUT()
  @route("/settings")
  @before(authorizeRoles([ROLES.ADMIN]))
  async settings(req: Request, res: Response) {
    res.send(await this.run(() => this.powerDispatchService.setEnabled(req.body.enabled)));
  }
  @GET()
  @route("/state")
  async state(req: Request, res: Response) {
    await this.powerDispatchService.initialize();
    const state = this.powerService.state();
    const meters = state.meters.map((m) => ({
      ...m,
      watts: m.reading?.watts ?? null,
      on: m.reading?.relayOn ?? null,
      lastSeenAt: m.reading?.sampledAt ?? null,
      online: !m.error && !!m.reading && Date.now() - m.reading.sampledAt <= 45000,
      stale: !m.reading || Date.now() - m.reading.sampledAt > 45000,
    }));
    const circuits = state.circuits.map((c) => {
      const members = meters.filter((m) => m.circuitId === c.id);
      const known = members.every((m) => m.online);
      const currentWatts = known ? members.reduce((sum, m) => sum + (m.watts || 0), 0) : null;
      const bed = this.powerService.bedAllowance();
      const reservedWatts = members.reduce(
        (sum, m) =>
          sum +
          Math.max(
            0,
            Math.max(
              state.reservations.find((r) => r.printerId === m.printerId)?.startupWatts || 0,
              bed?.printerId === m.printerId ? bed.watts : 0,
            ) - (m.watts || 0),
          ),
        0,
      );
      return {
        ...c,
        currentWatts,
        reservedWatts,
        availableWatts: currentWatts === null ? null : c.maxWatts - currentWatts - reservedWatts,
      };
    });
    const printers = await this.printerCache.listCachedPrinters(true);
    const printerSettings = printers.map((p) => ({
      printerId: p.id,
      startupWatts:
        state.printerSettings.find((s) => s.printerId === p.id)?.startupWatts ?? (p.printerType === 1 ? 1500 : 1000),
    }));
    const alerts = state.alerts.map((a) => ({
      ...a,
      printerName: printers.find((p) => p.id === a.printerId)?.name || `Printer ${a.printerId}`,
    }));
    // Retained server file paths/hashes and meter credentials are never sent to browsers.
    const attempts = state.attempts.map(publicAttempt);
    res.send({ ...state, circuits, meters, printerSettings, alerts, attempts });
  }
  @POST()
  @route("/circuits")
  @before(authorizeRoles([ROLES.ADMIN]))
  async createCircuit(req: Request, res: Response) {
    res.send(await this.run(() => this.powerService.saveCircuit(req.body)));
  }
  @PUT()
  @route("/circuits/:id")
  @before(authorizeRoles([ROLES.ADMIN]))
  async updateCircuit(req: Request, res: Response) {
    res.send(await this.run(() => this.powerService.saveCircuit(req.body, req.params.id as string)));
  }
  @DELETE()
  @route("/circuits/:id")
  @before(authorizeRoles([ROLES.ADMIN]))
  async deleteCircuit(req: Request, res: Response) {
    await this.run(() => this.powerService.deleteCircuit(req.params.id as string));
    res.send({});
  }
  @POST()
  @route("/meters/test")
  @before(authorizeRoles([ROLES.ADMIN]))
  async testMeter(req: Request, res: Response) {
    res.send(await this.run(() => this.powerService.testMeter(req.body)));
  }
  @POST()
  @route("/meters")
  @before(authorizeRoles([ROLES.ADMIN]))
  async createMeter(req: Request, res: Response) {
    res.send(await this.run(() => this.powerService.saveMeter(req.body)));
  }
  @PATCH()
  @route("/meters/:id")
  @before(authorizeRoles([ROLES.ADMIN]))
  async updateMeter(req: Request, res: Response) {
    res.send(await this.run(() => this.powerService.saveMeter(req.body, req.params.id as string)));
  }
  @DELETE()
  @route("/meters/:id")
  @before(authorizeRoles([ROLES.ADMIN]))
  async deleteMeter(req: Request, res: Response) {
    await this.run(() => this.powerService.deleteMeter(req.params.id as string));
    res.send({});
  }
  @POST()
  @route("/meters/:id/switch")
  async switchMeter(req: Request, res: Response) {
    if (req.body.confirm !== true || typeof req.body.on !== "boolean")
      throw new ConflictException("Confirm the requested power change.");
    res.send(await this.run(() => this.powerService.switchMeter(req.params.id as string, req.body.on)));
  }
  @PUT()
  @route("/printers/:id")
  @before(authorizeRoles([ROLES.ADMIN]))
  async startup(req: Request, res: Response) {
    res.send(await this.run(() => this.powerService.setPrinterStartup(Number(req.params.id), req.body.startupWatts)));
  }
  @POST()
  @route("/attempts/:id/schedule")
  async schedule(req: Request, res: Response) {
    res.send({
      attempt: publicAttempt(
        await this.run(() => this.powerService.scheduleAttempt(req.params.id as string, req.body.minutes)),
      ),
    });
  }
  @POST()
  @route("/attempts/:id/cancel")
  async cancel(req: Request, res: Response) {
    res.send({
      attempt: publicAttempt(await this.run(() => this.powerService.cancelAttempt(req.params.id as string))),
    });
  }
  @POST()
  @route("/attempts/:id/resolve")
  @before(authorizeRoles([ROLES.ADMIN]))
  async resolve(req: Request, res: Response) {
    res.send({
      attempt: publicAttempt(await this.run(() => this.powerService.resolveUncertainAttempt(req.params.id as string))),
      message: "Printers verified connected and idle. Capacity reservation released; nothing was resent.",
    });
  }
  @POST()
  @route("/alerts/:id/dismiss")
  async dismiss(req: Request, res: Response) {
    await this.run(() => this.powerService.dismissAlert(req.params.id as string));
    res.send({});
  }
  @POST()
  @route("/prepare-upload")
  async prepareUpload(req: Request, res: Response) {
    const files = await this.multerService.multerLoadFileAsync(req, res, [".3mf"], true);
    try {
      if (files?.length !== 1) throw new ConflictException("Choose one sliced 3MF for filament selection.");
      let ids;
      try {
        ids = JSON.parse(req.body.printerIds);
      } catch {
        throw new ConflictException("Printer IDs must be a JSON array.");
      }
      const printerIds = z.array(printerIdSchema).min(1).max(100).parse(ids);
      res.send(await this.powerDispatchService.prepareUpload(printerIds, files[0]));
    } finally {
      for (const file of files || []) this.multerService.clearUploadedFile(file);
    }
  }
  @POST()
  @route("/prepare-jobs")
  async prepareJobs(req: Request, res: Response) {
    const input = preparedJobsSchema.parse(req.body);
    res.send(await this.powerDispatchService.prepareJobs(input.jobs));
  }
  @POST()
  @route("/check-print-filenames")
  async checkPrintFilenames(req: Request, res: Response) {
    const { jobs } = preparedJobsSchema.parse(req.body);
    await this.powerDispatchService.checkPrintFilenames(jobs);
    res.send({ valid: true });
  }
  @POST()
  @route("/upload")
  async upload(req: Request, res: Response) {
    const files = await this.multerService.multerLoadFileAsync(req, res, [".gcode", ".3mf", ".bgcode"], true);
    try {
      if (files?.length !== 1) throw new ConflictException("Upload one G-code file per printer batch.");
      let ids;
      try {
        ids = JSON.parse(req.body.printerIds);
      } catch {
        throw new ConflictException("Printer batch IDs must be a JSON array.");
      }
      if (!Array.isArray(ids)) throw new ConflictException("Printer batch IDs must be an array.");
      const key = typeof req.body.clientUploadId === "string" ? req.body.clientUploadId : undefined;
      let selections;
      try {
        selections = req.body.printOptions === undefined ? [] : JSON.parse(req.body.printOptions);
      } catch {
        throw new ConflictException("Filament selections must be valid JSON.");
      }
      const printOptions = printerSelectionsSchema.parse(selections);
      const result = await this.run(() =>
        this.powerDispatchService.upload(ids, files[0], key, undefined, printOptions),
      );
      res.send(result);
    } finally {
      for (const file of files || []) this.multerService.clearUploadedFile(file);
    }
  }
}
