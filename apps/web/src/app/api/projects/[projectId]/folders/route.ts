import { listFolders, listFolderCounts, listFolderTree, createFolder } from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createFolderBodySchema, parseFolderListQuery } from '@/lib/api/schemas'
import { jsonCreated, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params

    const { view, externalRef } = parseFolderListQuery(new URL(request.url).searchParams)
    // WI-127: the app asks for a slim view; without `view` the body is every field, as scripts and the importer read it.
    if (view === 'tree') return jsonSuccess(await listFolderTree(actor.id, projectId))
    if (view === 'counts') return jsonSuccess(await listFolderCounts(actor.id, projectId))
    const { folders, unfiledCount, totalCount } = await listFolders(actor.id, projectId, { externalRef })

    return jsonSuccess({ folders, unfiledCount, totalCount })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = createFolderBodySchema.parse(await request.json())

    const folder = await createFolder({
      actorId: actor.id,
      projectId,
      name: body.name,
      parentId: body.parentId,
      position: body.position,
      description: body.description,
      externalSource: body.externalSource,
      externalId: body.externalId,
      createdAt: body.createdAt,
      createdBy: body.createdBy,
      updatedAt: body.updatedAt,
    })

    return jsonCreated(folder)
  } catch (err) {
    return handleRouteError(err)
  }
}
