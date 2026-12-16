var FlowqFeederTask = class {
  flowqFeederService;
  constructor(flowqFeederService) {
    this.flowqFeederService = flowqFeederService;
  }
  async run() {
    await this.flowqFeederService.tick();
  }
};

export { FlowqFeederTask };
