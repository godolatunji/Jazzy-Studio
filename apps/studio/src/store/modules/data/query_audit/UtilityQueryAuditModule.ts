import Vue from "vue";
import { Module } from "vuex";
import { State as RootState } from "@/store";
import {
  TransportQueryAudit,
  TransportQueryAuditDetail,
} from "@/common/transport/TransportQueryAudit";

type State = Record<string, never>;

export const UtilQueryAuditModule: Module<State, RootState> = {
  namespaced: true,
  state: {},
  actions: {
    async initialize() {
      // noop
    },
    async load() {},
    async list(
      _context,
      { queryId, limit }: { queryId: number; limit?: number }
    ): Promise<TransportQueryAudit[]> {
      return await Vue.prototype.$util.send("appdb/queryAudit/find", {
        options: { where: { favoriteQueryId: queryId }, take: limit },
      });
    },
    async get(
      _context,
      { auditId }: { auditId: number }
    ): Promise<TransportQueryAuditDetail> {
      return await Vue.prototype.$util.send("appdb/queryAudit/get", { auditId });
    },
    async restore(
      _context,
      { auditId }: { auditId: number }
    ): Promise<void> {
      await Vue.prototype.$util.send("appdb/queryAudit/restore", { auditId });
    },
  },
};
