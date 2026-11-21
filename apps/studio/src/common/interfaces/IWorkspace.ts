export interface IWorkspace {
  id: number
  type: 'local'
  name: string,
  icon?: string
  active: boolean
  level: string
}

/**
 * The only workspace: saved connections, queries and folders all live in the
 * local app database, scoped by `workspaceId = -1`.
 */
export const LocalWorkspace: IWorkspace = {
  // can never exist in a real database
  id: -1,
  level: 'local',
  type: 'local',
  name: 'Local Workspace',
  icon: 'laptop',
  active: true,
}
