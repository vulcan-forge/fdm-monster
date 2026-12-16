import { ChangeLogService } from "@/services/change-log/change-log.service";

export class ChangeLogTask {
  constructor(private readonly changeLogService: ChangeLogService) {}
  async run(): Promise<void> {
    await this.changeLogService.checkForUpdates();
  }
}
