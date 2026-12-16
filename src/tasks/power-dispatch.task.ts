import { PowerDispatchService } from "@/services/power-dispatch.service";
export class PowerDispatchTask {
  constructor(private powerDispatchService: PowerDispatchService) {}
  async run() {
    await this.powerDispatchService.tick();
  }
}
