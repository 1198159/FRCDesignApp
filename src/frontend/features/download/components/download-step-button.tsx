import { ReactNode } from "react";
import { Button, Group } from "@mantine/core";
import { DownloadSimpleIcon, PrinterIcon } from "@phosphor-icons/react";
import { type InsertableOut } from "@backend/features/library/contract";
import { type PartialSelection } from "@backend/features/configurations/contract";
import { useIsConnectedToOnshape } from "../../../lib/onshape-params";
import { useSlicerBridge } from "../../../lib/slicer-bridge";
import { useAccessData } from "../../auth/access-level";
import { startSignIn, useBrowserSignInMutation } from "../../auth/sign-in";
import { useIsFetchingConfiguration } from "../../insert/queries";
import {
    type DownloadArgs,
    useOpenInSlicerMutation,
    useStepExportMutation
} from "../queries";
import { m } from "../../../paraglide/messages";

interface DownloadStepButtonProps extends DownloadArgs {
    insertable: InsertableOut;
    selection?: PartialSelection;
}

/** Standalone only: inside Onshape the part is inserted, and Onshape exports it. */
export function DownloadStepButton(props: DownloadStepButtonProps): ReactNode {
    const { insertable, selection, isFavorite, source } = props;
    const isConnected = useIsConnectedToOnshape();
    const { signedIn, isPending } = useAccessData();
    const exportMutation = useStepExportMutation(insertable, selection, {
        isFavorite,
        source
    });
    const slicerBridge = useSlicerBridge();
    const browserSignIn = useBrowserSignInMutation();
    const slicerMutation = useOpenInSlicerMutation(
        insertable,
        selection,
        { isFavorite, source },
        slicerBridge
    );
    const isLoadingConfiguration = useIsFetchingConfiguration(
        insertable.id,
        insertable.microversionId
    );

    if (isConnected || isPending) {
        return null;
    }

    // The export runs as the caller, since Onshape refuses an unsigned one.
    if (!signedIn && slicerBridge) {
        return (
            <Button
                variant="filled"
                leftSection={<DownloadSimpleIcon />}
                loading={browserSignIn.isPending}
                onClick={() => browserSignIn.mutate()}
            >
                {browserSignIn.isPending
                    ? m.downloadStepWaitingForBrowser()
                    : m.downloadStepSignInWithBrowser()}
            </Button>
        );
    }

    if (!signedIn) {
        return (
            <Button
                variant="filled"
                leftSection={<DownloadSimpleIcon />}
                onClick={startSignIn}
            >
                {m.downloadStepSignIn()}
            </Button>
        );
    }

    const isBusy = exportMutation.isPending || slicerMutation.isPending;
    const downloadButton = (
        <Button
            variant={slicerBridge ? "default" : "filled"}
            leftSection={<DownloadSimpleIcon />}
            loading={isLoadingConfiguration || exportMutation.isPending}
            disabled={slicerMutation.isPending}
            onClick={() => exportMutation.mutate()}
        >
            {m.downloadStepButton()}
        </Button>
    );

    if (!slicerBridge) {
        return downloadButton;
    }

    return (
        <Group gap="xs" grow>
            <Button
                variant="filled"
                leftSection={<PrinterIcon />}
                loading={isLoadingConfiguration || slicerMutation.isPending}
                disabled={isBusy && !slicerMutation.isPending}
                onClick={() => slicerMutation.mutate()}
            >
                {m.downloadStepOpenInSlicer()}
            </Button>
            {downloadButton}
        </Group>
    );
}
