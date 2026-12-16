import { ConflictException } from "@/exceptions/runtime.exceptions";
import { LoggerService } from "@/handlers/logger";
import { CreatePrinterDto, PrinterDto } from "@/services/interfaces/printer.dto";
import { Printer } from "@/entities/printer.entity";
import { BaseService } from "@/services/orm/base.service";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import type { IPrinterService } from "@/services/interfaces/printer.service.interface";
import { validateInput } from "@/handlers/validators";
import {
  BatchPrinterCreatedEvent,
  PrinterCreatedEvent,
  printerEvents,
  PrintersDeletedEvent,
  PrinterUpdatedEvent,
} from "@/constants/event.constants";
import EventEmitter2 from "eventemitter2";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import { normalizeUrl } from "@/utils/normalize-url";
import { defaultHttpProtocol } from "@/utils/url.utils";
import {
  createPrinterSchema,
  updatePrinterDisabledReasonSchema,
  updatePrinterEnabledSchema,
} from "@/services/validators/printer-service.validation";
import { PrinterType } from "@/services/printer-api.interface";
import { z } from "zod";

export class PrinterService extends BaseService(Printer, PrinterDto, CreatePrinterDto) implements IPrinterService {
  private readonly logger: LoggerService;

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly eventEmitter2: EventEmitter2,
  ) {
    super(typeormService);
    this.logger = loggerFactory(PrinterService.name);
  }

  toDto(entity: Printer): PrinterDto {
    return {
      id: entity.id,
      name: entity.name,
      enabled: entity.enabled,
      disabledReason: entity.disabledReason,
      dateAdded: entity.dateAdded,
      apiKey: entity.apiKey,
      username: entity.username,
      password: entity.password,
      printerURL: entity.printerURL,
      printerType: entity.printerType as PrinterType,
    };
  }

  async list(): Promise<Printer[]> {
    return this.repository.find({
      order: {
        dateAdded: "ASC",
      },
    });
  }

  private writeQueue: Promise<unknown> = Promise.resolve();

  private serializeWrite<T>(action: () => Promise<T>) {
    const result = this.writeQueue.then(action);
    this.writeQueue = result.catch(() => undefined);
    return result;
  }

  private async assertUniqueMoonrakerEndpoint(
    candidate: Pick<Partial<Printer>, "printerType" | "enabled" | "printerURL">,
    id?: number,
    peers?: Pick<Partial<Printer>, "id" | "name" | "printerType" | "enabled" | "printerURL">[],
  ) {
    if (candidate.printerType !== 1 || candidate.enabled === false || !candidate.printerURL) return;
    const endpoint = (value: string) => {
      const url = new URL(normalizeUrl(value, { defaultProtocol: defaultHttpProtocol }));
      const path = url.pathname.replace(/\/+$/, "");
      const port =
        !path && ["", "80", "443", "7125"].includes(url.port)
          ? "moonraker"
          : url.port || (url.protocol === "https:" ? "443" : "80");
      return `${url.hostname.toLowerCase()}:${port}${path}`;
    };
    const key = endpoint(candidate.printerURL);
    const duplicate = (peers ?? (await this.list())).find(
      (p) =>
        (id === undefined || p.id !== id) &&
        p.enabled !== false &&
        p.printerType === 1 &&
        p.printerURL &&
        endpoint(p.printerURL) === key,
    );
    if (duplicate)
      throw new ConflictException(
        `This Moonraker address is already assigned to ${duplicate.name}. Use the other printer's own IP address; two records cannot share one printer endpoint.`,
      );
  }

  async create(newPrinter: z.infer<typeof createPrinterSchema>, emitEvent = true): Promise<Printer> {
    return this.serializeWrite(() => this.createStored(newPrinter, emitEvent));
  }

  private async createStored(newPrinter: z.infer<typeof createPrinterSchema>, emitEvent = true): Promise<Printer> {
    const mergedPrinter = await this.validateAndDefault(newPrinter);
    await this.assertUniqueMoonrakerEndpoint(mergedPrinter);
    mergedPrinter.dateAdded = Date.now();
    const printer = await super.create(mergedPrinter);
    if (emitEvent) {
      this.eventEmitter2.emit(printerEvents.printerCreated, { printer } satisfies PrinterCreatedEvent);
    }
    return printer;
  }

  /**
   * Explicit patching of printer document
   */
  async update(printerId: number, partial: Partial<Printer>): Promise<Printer> {
    return this.serializeWrite(() => this.updateStored(printerId, partial));
  }

  private async updateStored(printerId: number, partial: Partial<Printer>) {
    const printer = await this.get(printerId);
    if (partial.printerURL) {
      partial.printerURL = normalizeUrl(partial.printerURL, { defaultProtocol: defaultHttpProtocol });
    }
    Object.assign(printer, partial);
    const { printerURL, apiKey, enabled, name, printerType, password, username } = await validateInput(
      printer,
      createPrinterSchema,
    );

    await this.assertUniqueMoonrakerEndpoint({ printerURL, enabled, printerType }, printerId);
    const updatedPrinter = await super.update(printerId, {
      printerURL,
      name,
      apiKey,
      enabled,
      printerType,
      password: password ?? undefined,
      username: username ?? undefined,
    });
    this.eventEmitter2.emit(printerEvents.printerUpdated, { printer } satisfies PrinterUpdatedEvent);
    return updatedPrinter;
  }

  async batchImport(printers: Partial<Printer>[]): Promise<Printer[]> {
    if (!printers?.length) return [];

    const existingPrinters = await this.list();
    const validatedPrinters = [];
    for (let printer of printers) {
      const validated = await this.validateAndDefault(printer as z.infer<typeof createPrinterSchema>);
      await this.assertUniqueMoonrakerEndpoint(validated, undefined, [...existingPrinters, ...validatedPrinters]);
      validatedPrinters.push(validated);
    }

    this.logger.log("Validation passed");
    // We've passed validation completely - creation will likely succeed
    const newPrinters = [];
    for (let printer of validatedPrinters) {
      const createdPrinter = await this.create(printer, false);
      newPrinters.push(createdPrinter);
    }

    this.logger.log("Batch create succeeded");
    this.eventEmitter2.emit(printerEvents.batchPrinterCreated, {
      printers: newPrinters,
    } satisfies BatchPrinterCreatedEvent);
    return newPrinters;
  }

  override async delete(printerId: number, emitEvent = true): Promise<void> {
    await this.repository.delete([printerId]);
    if (emitEvent) {
      this.eventEmitter2.emit(printerEvents.printersDeleted, {
        printerIds: [printerId],
      } satisfies PrintersDeletedEvent);
    }
  }

  async deleteMany(printerIds: number[], emitEvent = true): Promise<void> {
    await this.repository.delete(printerIds);
    if (emitEvent) {
      this.eventEmitter2.emit(printerEvents.printersDeleted, { printerIds } satisfies PrintersDeletedEvent);
    }
  }

  async updateDisabledReason(printerId: number, disabledReason: string | null): Promise<Printer> {
    await validateInput({ disabledReason }, updatePrinterDisabledReasonSchema);
    return this.update(printerId, { disabledReason });
  }

  async updateEnabled(printerId: number, enabled: boolean): Promise<Printer> {
    await validateInput({ enabled }, updatePrinterEnabledSchema);
    return this.update(printerId, { enabled });
  }

  updateFeedRate(printerId: number, feedRate: number): Promise<Printer> {
    return this.update(printerId, { feedRate });
  }

  updateFlowRate(printerId: number, flowRate: number): Promise<Printer> {
    return this.update(printerId, { flowRate });
  }

  private async validateAndDefault(printer: z.infer<typeof createPrinterSchema>) {
    const mergedPrinter = {
      enabled: true,
      ...printer,
    };
    if (mergedPrinter.printerURL?.length) {
      mergedPrinter.printerURL = normalizeUrl(mergedPrinter.printerURL, { defaultProtocol: defaultHttpProtocol });
    }
    return await validateInput(mergedPrinter, createPrinterSchema);
  }
}
