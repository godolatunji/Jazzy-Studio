import { UtilConnectionFolderModule } from "@/store/modules/data/connection_folder/UtilityConnectionFolderModule";
import { UtilQueryFolderModule } from "@/store/modules/data/query_folder/UtilityQueryFolderModule";
import { UtilConnectionModule } from "./modules/data/connection/UtilityConnectionModule";
import { UtilQueryModule } from "./modules/data/query/UtilityQueryModule";
import { UtilQueryAuditModule } from "./modules/data/query_audit/UtilityQueryAuditModule";
import { UtilUsedConnectionModule } from "./modules/data/used_connection/UtilityUsedConnectionModule";
import { UtilUsedQueryModule } from "./modules/data/used_query/UtilityUsedQueryModule";

/**
 * Vuex modules that hold the user's saved data. Every one of them reads and
 * writes the local app database through the utility process.
 */
export const DataModules = [
  {
    path: 'data/queries',
    module: UtilQueryModule,
  },
  {
    path: 'data/queryAudits',
    module: UtilQueryAuditModule,
  },
  {
    path: 'data/connections',
    module: UtilConnectionModule,
  },
  {
    path: 'data/queryFolders',
    module: UtilQueryFolderModule,
  },
  {
    path: 'data/connectionFolders',
    module: UtilConnectionFolderModule,
  },
  {
    path: 'data/usedQueries',
    module: UtilUsedQueryModule,
  },
  {
    path: 'data/usedconnections',
    module: UtilUsedConnectionModule,
  },
]
