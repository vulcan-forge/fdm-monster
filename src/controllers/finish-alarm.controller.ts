import { before, GET, POST, PUT, route } from "awilix-express";
import type { Request, Response } from "express";
import multer from "multer";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { ROLES } from "@/constants/authorization.constants";
import { BadRequestException } from "@/exceptions/runtime.exceptions";
import { validateInput } from "@/handlers/validators";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { demoUserNotAllowed } from "@/middleware/demo.middleware";
import { AppConstants } from "@/server.constants";
import { alarmUpdateSchema, FinishAlarmStore } from "@/services/finish-alarm.service";
import { SocketIoGateway } from "@/state/socket-io.gateway";
import { getDatabaseFolder } from "@/utils/fs.utils";

let store: FinishAlarmStore;
function alarmStore() {
  return (store ??= new FinishAlarmStore(join(getDatabaseFolder(), "finish-alarm")));
}

const uploadMp3 = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 0, parts: 2 },
}).single("file");

@route(AppConstants.apiRoute + "/finish-alarm")
@before([authenticate()])
export class FinishAlarmController {
  constructor(private readonly socketIoGateway: SocketIoGateway) {}

  @GET()
  @route("/")
  async get(_req: Request, res: Response) {
    res.setHeader("Cache-Control", "no-store");
    res.send(await alarmStore().read());
  }

  @PUT()
  @route("/")
  @before([authorizeRoles([ROLES.ADMIN]), demoUserNotAllowed])
  async update(req: Request, res: Response) {
    const input = await validateInput(req.body, alarmUpdateSchema);
    const config = await alarmStore().update(input);
    this.socketIoGateway.send("finish-alarm-updated", {});
    res.send(config);
  }

  @POST()
  @route("/mp3")
  @before([authorizeRoles([ROLES.ADMIN]), demoUserNotAllowed])
  async upload(req: Request, res: Response) {
    try {
      await new Promise<void>((resolve, reject) => uploadMp3(req, res, (error) => (error ? reject(error) : resolve())));
    } catch (error) {
      if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
        res.status(413).send({ message: "The alarm MP3 must be 20 MiB or smaller." });
        return;
      }
      throw new BadRequestException("Upload a single MP3 file.");
    }
    if (!req.file?.buffer.length) throw new BadRequestException("Choose an MP3 file.");
    const config = await alarmStore().upload(req.file.originalname, req.file.buffer);
    this.socketIoGateway.send("finish-alarm-updated", {});
    res.send(config);
  }

  @GET()
  @route("/mp3")
  async download(_req: Request, res: Response) {
    const file = await alarmStore().openMp3();
    try {
      res.set({
        "Cache-Control": "private, no-store",
        "Content-Type": "audio/mpeg",
        "X-Content-Type-Options": "nosniff",
        "Content-Length": String((await file.stat()).size),
      });
      await pipeline(file.createReadStream(), res);
    } finally {
      await file.close();
    }
  }
}
