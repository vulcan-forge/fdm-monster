import { before, DELETE, GET, POST, PUT, route } from "awilix-express";
import type { Request, Response } from "express";
import { z } from "zod";
import { AppConstants } from "@/server.constants";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { demoUserNotAllowed } from "@/middleware/demo.middleware";
import { validateInput } from "@/handlers/validators";
import { BedCheckService } from "@/services/bed-check/bed-check.service";
import { PowerDispatchService } from "@/services/power-dispatch.service";
import { PowerService } from "@/services/power/power.service";

const idSchema = z.coerce.number().int().positive();
const uuidSchema = z.string().uuid();
const modeSchema = z.object({ mode: z.enum(["test", "enforce"]) }).strict();
const labelSchema = z.string().trim().min(1).max(80);
const calibrateSchema = z.object({ confirmEmpty: z.literal(true), label: labelSchema.optional() }).strict();
const regionSchema = z
  .object({
    bedPolygon: z.array(z.tuple([z.number().finite().min(0).max(1), z.number().finite().min(0).max(1)])).length(4),
  })
  .strict();
const coverageSchema = z
  .object({
    confirmFullBedVisible: z.literal(true),
    confirmPositionTests: z.literal(true),
    configuration: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
const overrideSchema = z
  .object({ inspectionId: uuidSchema, confirm: z.literal(true), reason: z.string().trim().min(5).max(500) })
  .strict();
const emptySchema = z.object({}).strict();

@route(AppConstants.apiRoute + "/bed-check")
@before([authenticate(), authorizeRoles([ROLES.ADMIN, ROLES.OPERATOR])])
export class BedCheckController {
  constructor(
    private readonly bedCheckService: BedCheckService,
    private readonly powerDispatchService: PowerDispatchService,
    private readonly powerService: PowerService,
  ) {}

  private async state() {
    await this.powerDispatchService.initialize();
    return await this.bedCheckService.state(this.powerService.state().attempts);
  }
  private async printerState() {
    return (await this.state()).printers[0];
  }

  @GET()
  @route("")
  async list(_req: Request, res: Response): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.send(await this.state());
  }

  @POST()
  @route("/:id/inspect")
  @before([demoUserNotAllowed])
  async inspect(req: Request, res: Response): Promise<void> {
    const id = await validateInput(req.params.id, idSchema);
    await validateInput(req.body || {}, emptySchema);
    await this.bedCheckService.inspect(id, req.user?.id);
    res.setHeader("Cache-Control", "no-store");
    res.send(await this.printerState());
  }

  @PUT()
  @route("/:id/settings")
  @before([authorizeRoles([ROLES.ADMIN]), demoUserNotAllowed])
  async settings(req: Request, res: Response): Promise<void> {
    const id = await validateInput(req.params.id, idSchema);
    const { mode } = await validateInput(req.body, modeSchema);
    await this.bedCheckService.setMode(id, mode, req.user?.id);
    res.send(await this.printerState());
  }

  @POST()
  @route("/:id/calibrate")
  @before([authorizeRoles([ROLES.ADMIN]), demoUserNotAllowed])
  async calibrate(req: Request, res: Response): Promise<void> {
    const id = await validateInput(req.params.id, idSchema);
    const { label } = await validateInput(req.body, calibrateSchema);
    await this.bedCheckService.calibrate(id, req.user?.id, label);
    res.send(await this.printerState());
  }

  @PUT()
  @route("/:id/region")
  @before([authorizeRoles([ROLES.ADMIN]), demoUserNotAllowed])
  async region(req: Request, res: Response): Promise<void> {
    const id = await validateInput(req.params.id, idSchema);
    const { bedPolygon } = await validateInput(req.body, regionSchema);
    await this.bedCheckService.setRegion(id, bedPolygon, req.user?.id);
    res.send(await this.printerState());
  }

  @POST()
  @route("/:id/coverage")
  @before([authorizeRoles([ROLES.ADMIN]), demoUserNotAllowed])
  async coverage(req: Request, res: Response): Promise<void> {
    const id = await validateInput(req.params.id, idSchema);
    const approval = await validateInput(req.body, coverageSchema);
    await this.bedCheckService.approveCoverage(id, approval, req.user?.id);
    res.send(await this.printerState());
  }

  @PUT()
  @route("/:id/references/:referenceId")
  @before([authorizeRoles([ROLES.ADMIN]), demoUserNotAllowed])
  async renameReference(req: Request, res: Response): Promise<void> {
    const id = await validateInput(req.params.id, idSchema);
    const referenceId = await validateInput(req.params.referenceId, uuidSchema);
    const { label } = await validateInput(req.body, z.object({ label: labelSchema }).strict());
    await this.bedCheckService.renameReference(id, referenceId, label, req.user?.id);
    res.send(await this.printerState());
  }

  @DELETE()
  @route("/:id/references/:referenceId")
  @before([authorizeRoles([ROLES.ADMIN]), demoUserNotAllowed])
  async deleteReference(req: Request, res: Response): Promise<void> {
    const id = await validateInput(req.params.id, idSchema);
    const referenceId = await validateInput(req.params.referenceId, uuidSchema);
    await validateInput(req.body || {}, emptySchema);
    await this.bedCheckService.deleteReference(id, referenceId, req.user?.id);
    res.send(await this.printerState());
  }

  @GET()
  @route("/:id/reference")
  async reference(req: Request, res: Response): Promise<void> {
    const id = await validateInput(req.params.id, idSchema);
    const { referenceId } = await validateInput(req.query, z.object({ referenceId: uuidSchema.optional() }).strict());
    res.setHeader("Cache-Control", "no-store");
    res.type("image/jpeg").send(await this.bedCheckService.image(id, undefined, { referenceId }));
  }

  @GET()
  @route("/:id/inspections/:inspectionId/frame")
  async frame(req: Request, res: Response): Promise<void> {
    const id = await validateInput(req.params.id, idSchema);
    const inspectionId = await validateInput(req.params.inspectionId, uuidSchema);
    res.setHeader("Cache-Control", "no-store");
    res.type("image/jpeg").send(await this.bedCheckService.image(id, inspectionId));
  }

  @GET()
  @route("/:id/inspections/:inspectionId/difference")
  async difference(req: Request, res: Response): Promise<void> {
    const id = await validateInput(req.params.id, idSchema);
    const inspectionId = await validateInput(req.params.inspectionId, uuidSchema);
    res.setHeader("Cache-Control", "no-store");
    res.type("image/jpeg").send(await this.bedCheckService.image(id, inspectionId, { variant: "difference" }));
  }

  @POST()
  @route("/attempts/:attemptId/retry")
  @before([demoUserNotAllowed])
  async retry(req: Request, res: Response): Promise<void> {
    const attemptId = await validateInput(req.params.attemptId, uuidSchema);
    await validateInput(req.body || {}, emptySchema);
    res.send(await this.powerDispatchService.retryBedCheck(attemptId));
  }

  @POST()
  @route("/attempts/:attemptId/override")
  @before([demoUserNotAllowed])
  async override(req: Request, res: Response): Promise<void> {
    const attemptId = await validateInput(req.params.attemptId, uuidSchema);
    const { inspectionId, reason } = await validateInput(req.body, overrideSchema);
    res.send(await this.powerDispatchService.retryBedCheck(attemptId, { inspectionId, reason, userId: req.user?.id }));
  }
}
