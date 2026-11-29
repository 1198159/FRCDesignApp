import { and, eq } from "drizzle-orm";
import { HttpStatus } from "http-status-ts";
import z from "zod";
import { getDb, type Db } from "../../db/client";
import { insertables } from "../../db/schema";
import { internalError } from "../../lib/api-error";
import { cacheMiddleware } from "../../lib/cache";
import { type AppContext, getApp } from "../../lib/context";
import {
    getTranslation,
    downloadExternalData,
    OnshapeTranslationState,
    type OnshapeTranslation,
    startStepExport
} from "../../lib/onshape/endpoints/translations";
import { toElementPath } from "../../lib/onshape/path";
import { getInsertableParam, insertableRoute } from "../../lib/route-params";
import { validate } from "../../lib/validate";
import { requireSignInMiddleware } from "../auth/guards";
import { getOnshapeApiFromSessionId } from "../auth/request-auth";
import { getSessionId } from "../auth/session";
import { kvStore } from "../../lib/kv-store";
import { type OAuthApi } from "../../lib/onshape/client";
import { trackDownload } from "../analytics/tracking";
import { CLIENT_USE_SOURCES, UseSource } from "../analytics/usage";
import { onshapeOverrides } from "../configurations/selection";
import { encodeConfiguration } from "../configurations/utils";
import {
    readSelection,
    selectionSchema
} from "../library/insertables/read-selection";
import {
    slicerHandoffPath,
    StepExportState,
    type SlicerHandoffOut,
    type StepExportOut,
    type StepExportStatus
} from "./contract";

/** Long enough for the slicer to fetch the link the page just handed it. */
const SLICER_HANDOFF_TTL_SECONDS = 5 * 60;

/** The session a handoff link downloads as; the link's unguessable id is the only credential. */
interface SlicerHandoff {
    sessionId: string;
    translationId: string;
}

const slicerHandoffs = kvStore<SlicerHandoff>("slicer-handoff", {
    ttlSeconds: SLICER_HANDOFF_TTL_SECONDS
});

export const downloadRoutes = getApp();

downloadRoutes.use("/step-export/*", cacheMiddleware());

const stepExportBody = z.object({
    selection: selectionSchema,
    isFavorite: z.boolean().default(false),
    source: z.enum(CLIENT_USE_SOURCES).default(UseSource.BROWSE)
});

/** POST /api/step-export/insertable/:insertableId */
downloadRoutes.post(
    "/step-export" + insertableRoute(),
    requireSignInMiddleware,
    validate("json", stepExportBody),
    async (c) => {
        const insertableId = getInsertableParam(c);
        const db = getDb(c.env.DB);
        const row = await db
            .select({
                documentId: insertables.documentId,
                versionId: insertables.versionId,
                elementId: insertables.elementId,
                elementType: insertables.elementType,
                name: insertables.name,
                libraryId: insertables.libraryId
            })
            .from(insertables)
            .where(eq(insertables.id, insertableId))
            .get();
        if (!row) {
            throw internalError("Insertable not found", HttpStatus.NOT_FOUND);
        }

        const body = c.req.valid("json");
        const { selection, parameters } = await readSelection(
            db,
            insertableId,
            body.selection
        );
        const translation = await startStepExport(
            await c.var.getOnshapeApi(),
            toElementPath(row),
            row.elementType,
            {
                configuration: selection
                    ? encodeConfiguration(
                          onshapeOverrides(selection, parameters)
                      )
                    : "",
                destinationName: row.name
            }
        );
        await trackDownload(c, {
            libraryId: row.libraryId,
            path: toElementPath(row),
            insertableId,
            selection,
            parameters,
            isFavorite: body.isFavorite,
            source: body.source
        });
        return c.json({
            translationId: translation.id
        } satisfies StepExportOut);
    }
);

/** GET /api/step-export/:translationId */
downloadRoutes.get(
    "/step-export/:translationId",
    requireSignInMiddleware,
    async (c) => {
        const translation = await readLibraryTranslation(
            getDb(c.env.DB),
            await c.var.getOnshapeApi(),
            readTranslationParam(c)
        );
        return c.json({
            state: toExportState(translation)
        } satisfies StepExportStatus);
    }
);

/** GET /api/step-export/:translationId/file */
downloadRoutes.get(
    "/step-export/:translationId/file",
    requireSignInMiddleware,
    async (c) => {
        const db = getDb(c.env.DB);
        const api = await c.var.getOnshapeApi();
        const translation = await readLibraryTranslation(
            db,
            api,
            readTranslationParam(c)
        );
        return stepFileResponse(db, api, translation);
    }
);

/**
 * POST /api/step-export/:translationId/slicer-handoff
 *
 * A slicer fetches files without the browser's cookies, so the page hands it
 * a short-lived, single-use link that downloads as the caller.
 */
downloadRoutes.post(
    "/step-export/:translationId/slicer-handoff",
    requireSignInMiddleware,
    async (c) => {
        const db = getDb(c.env.DB);
        const translationId = readTranslationParam(c);
        const translation = await readLibraryTranslation(
            db,
            await c.var.getOnshapeApi(),
            translationId
        );
        if (translation.requestState !== OnshapeTranslationState.DONE) {
            throw internalError("Export not finished", HttpStatus.CONFLICT);
        }
        const handoffId = randomHandoffId();
        await slicerHandoffs.put(c.env.KV, handoffId, {
            sessionId: getSessionId(c),
            translationId
        });
        return c.json({
            path: slicerHandoffPath(handoffId),
            fileName: `${toSafeFileName(await findInsertableName(db, translation))}.step`
        } satisfies SlicerHandoffOut);
    }
);

/** GET /api/slicer-handoff/:handoffId — fetched by the slicer, not the page. */
downloadRoutes.get("/slicer-handoff/:handoffId", async (c) => {
    const handoffId = c.req.param("handoffId");
    const handoff = await slicerHandoffs.get(c.env.KV, handoffId);
    if (!handoff) {
        throw internalError("Link expired", HttpStatus.NOT_FOUND);
    }
    await slicerHandoffs.delete(c.env.KV, handoffId);
    const db = getDb(c.env.DB);
    const api = await getOnshapeApiFromSessionId(c.env.KV, handoff.sessionId);
    const translation = await readLibraryTranslation(
        db,
        api,
        handoff.translationId
    );
    return stepFileResponse(db, api, translation);
});

/** Part names carry inch marks, and Windows refuses those and a few others in a file name. */
function toSafeFileName(name: string): string {
    return name
        .replace(/"/g, "in")
        .replace(/[<>:/\\|?*]/g, "_")
        .trim();
}

function randomHandoffId(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function stepFileResponse(
    db: Db,
    api: OAuthApi,
    translation: OnshapeTranslation
): Promise<Response> {
    const [externalDataId] = translation.resultExternalDataIds ?? [];
    if (
        translation.requestState !== OnshapeTranslationState.DONE ||
        !externalDataId
    ) {
        throw internalError("Export not finished", HttpStatus.CONFLICT);
    }
    const file = await downloadExternalData(
        api,
        translation.documentId,
        externalDataId
    );
    const name = await findInsertableName(db, translation);
    return new Response(file.body, {
        headers: {
            "Content-Type": "model/step",
            "Content-Disposition": contentDisposition(`${name}.step`),
            "Cache-Control": "private, no-store"
        }
    });
}

function readTranslationParam(c: AppContext): string {
    const translationId = c.req.param("translationId");
    if (!translationId) {
        throw new Error("Missing translationId route param");
    }
    return translationId;
}

/**
 * Onshape scopes a translation to whoever started it; this also keeps the
 * routes from fetching anything but a library document's export.
 */
async function readLibraryTranslation(
    db: Db,
    api: OAuthApi,
    translationId: string
): Promise<OnshapeTranslation> {
    const translation = await getTranslation(api, translationId);
    const isLibraryDocument = await db
        .select({ id: insertables.id })
        .from(insertables)
        .where(eq(insertables.documentId, translation.documentId))
        .get();
    if (!isLibraryDocument) {
        throw internalError("Export not found", HttpStatus.NOT_FOUND);
    }
    return translation;
}

function toExportState(translation: OnshapeTranslation): StepExportState {
    switch (translation.requestState) {
        case OnshapeTranslationState.ACTIVE:
            return StepExportState.ACTIVE;
        case OnshapeTranslationState.DONE:
            return StepExportState.DONE;
        case OnshapeTranslationState.FAILED:
            console.error(
                `STEP export ${translation.id} failed: ${translation.failureReason}`
            );
            return StepExportState.FAILED;
    }
}

async function findInsertableName(
    db: Db,
    translation: OnshapeTranslation
): Promise<string> {
    const row = translation.requestElementId
        ? await db
              .select({ name: insertables.name })
              .from(insertables)
              .where(
                  and(
                      eq(insertables.documentId, translation.documentId),
                      eq(insertables.elementId, translation.requestElementId)
                  )
              )
              .get()
        : undefined;
    return row?.name ?? "export";
}

/** A plain fallback for old clients beside the UTF-8 name every browser now reads. */
function contentDisposition(fileName: string): string {
    const fallback = fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
