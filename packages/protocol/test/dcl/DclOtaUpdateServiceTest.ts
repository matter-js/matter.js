/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { PersistedFileDesignator } from "#bdx/PersistedFileDesignator.js";
import {
    DclOtaUpdateService,
    type DeviceSoftwareVersionModelDclSchemaWithSource,
    OtaUpdateError,
} from "#dcl/DclOtaUpdateService.js";
import { OtaImageWriter } from "#ota/OtaImageWriter.js";
import {
    type BlobStorageHandle,
    type Bytes,
    Crypto,
    DataWriter,
    Endian,
    Environment,
    HashAlgorithmId,
    MockFetch,
    MockStorageService,
    StandardCrypto,
    StorageError,
    StorageService,
} from "@matter/general";
import { VendorId } from "@matter/types";
import { createOtaImage, createVersionMetadata, mockVersionsList } from "./dcl-ota-test-helpers.js";

describe("DclOtaUpdateService", () => {
    let fetchMock: MockFetch;
    let environment: Environment;
    const crypto = new StandardCrypto();

    beforeEach(async () => {
        fetchMock = new MockFetch();
        environment = new Environment("test");

        new MockStorageService(environment);
        environment.set(Crypto, crypto);
    });

    afterEach(async () => {
        fetchMock.uninstall();
        if (environment.has(DclOtaUpdateService)) {
            await environment.get(DclOtaUpdateService).close();
        }
    });

    describe("checkForUpdate", () => {
        it("finds available update when newer version exists", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/3", createVersionMetadata(3));
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: true,
            });

            expect(update).to.not.be.undefined;
            expect(update?.softwareVersion).to.equal(3);
            expect(update?.softwareVersionString).to.equal("v3.0.0");
            expect(update?.otaUrl).to.equal("https://example.com/ota-v3.bin");
            expect(update?.otaFileSize).to.equal(1024n);
        });

        it("returns undefined when no newer versions available", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 3,
                isProduction: true,
            });

            expect(update).to.be.undefined;
        });

        it("skips invalid versions and finds next valid one", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/3", createVersionMetadata(3, false)); // Invalid
            fetchMock.addResponse("/dcl/model/versions/65521/32768/2", createVersionMetadata(2, true)); // Valid
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 1,
                isProduction: true,
            });

            expect(update).to.not.be.undefined;
            expect(update?.softwareVersion).to.equal(2);
        });

        it("skips versions without OTA URL", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/3", createVersionMetadata(3, true, false)); // No OTA
            fetchMock.addResponse("/dcl/model/versions/65521/32768/2", createVersionMetadata(2, true, true)); // Has OTA
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 1,
                isProduction: true,
            });

            expect(update).to.not.be.undefined;
            expect(update?.softwareVersion).to.equal(2);
        });

        it("returns undefined when all newer versions are invalid", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/3", createVersionMetadata(3, false));
            fetchMock.addResponse("/dcl/model/versions/65521/32768/2", createVersionMetadata(2, false));
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 1,
                isProduction: true,
            });

            expect(update).to.be.undefined;
        });

        it("checks version applicability range", async () => {
            const metadata3 = createVersionMetadata(3, true, true, {
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
            });

            const metadata2 = createVersionMetadata(2, true, true, {
                minApplicableSoftwareVersion: 0,
                maxApplicableSoftwareVersion: 0,
            });

            fetchMock.addResponse("/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/3", metadata3);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/2", metadata2);
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            // Current version 2 is within range [2, 2]
            const update1 = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: true,
            });
            expect(update1).to.not.be.undefined;
            expect(update1?.softwareVersion).to.equal(3);

            // Current version 1 is below range [2, 2] for v3, but version 2 is also not applicable (range [0, 0])
            fetchMock.clearCallLog();
            const update2 = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 1,
                isProduction: true,
            });
            expect(update2).to.be.undefined;
        });

        it("returns no update on DCL fetch failure", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768", { error: "Not found" }, { status: 404 });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            expect(
                await service.checkForUpdate({
                    vendorId: 0xfff1,
                    productId: 0x8000,
                    currentSoftwareVersion: 1,
                    isProduction: true,
                }),
            ).to.be.undefined;
        });

        it("uses test DCL when production is false", async () => {
            // Add less specific mock first, more specific last (they're checked in reverse order)
            fetchMock.addResponse("test-net.dcl.csa-iot.org/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse(
                "test-net.dcl.csa-iot.org/dcl/model/versions/65521/32768/3",
                createVersionMetadata(3),
            );
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: false,
            });

            expect(update).to.not.be.undefined;
            const callLog = fetchMock.getCallLog();
            expect(callLog.some(call => call.url.includes("test-net"))).to.be.true;
        });

        it("checks for a specific target version when provided", async () => {
            // Only need to mock the specific version, not the versions list
            fetchMock.addResponse("/dcl/model/versions/65521/32768/2", createVersionMetadata(2));
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 1,
                isProduction: true,
                targetSoftwareVersion: 2,
            }); // Current: 1, Target: 2

            expect(update).to.not.be.undefined;
            expect(update?.softwareVersion).to.equal(2);

            // Verify that the versions list endpoint was NOT called
            const callLog = fetchMock.getCallLog();
            expect(callLog[0].url).to.include("/dcl/model/versions/65521/32768/2");
            expect(callLog.some(({ url }) => url.endsWith("/dcl/model/versions/65521/32768"))).to.be.false;
        });

        it("takes the specification version from the compliance record", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768/2", createVersionMetadata(2));
            fetchMock.addResponse("/dcl/compliance/compliance-info/65521/32768/2/matter", {
                complianceInfo: {
                    vid: 0xfff1,
                    pid: 0x8000,
                    softwareVersion: 2,
                    certificationType: "matter",
                    history: [],
                    specificationVersion: 0x01040200,
                    schemaVersion: 1,
                },
            });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 1,
                isProduction: true,
                targetSoftwareVersion: 2,
            });

            expect(update?.specificationVersion).to.equal(0x01040200);
        });

        it("returns the update without specification version when the compliance record is missing", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768/2", createVersionMetadata(2));
            fetchMock.addResponse(
                "/dcl/compliance/compliance-info/65521/32768/2/matter",
                { code: 5, message: "rpc error: not found", details: [] },
                { status: 404 },
            );
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 1,
                isProduction: true,
                targetSoftwareVersion: 2,
            });

            expect(update?.softwareVersion).to.equal(2);
            expect(update?.specificationVersion).to.be.undefined;
        });

        it("treats a zero specification version in the compliance record as unknown", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768/2", createVersionMetadata(2));
            fetchMock.addResponse("/dcl/compliance/compliance-info/65521/32768/2/matter", {
                complianceInfo: {
                    vid: 0xfff1,
                    pid: 0x8000,
                    softwareVersion: 2,
                    certificationType: "matter",
                    history: [],
                    specificationVersion: 0,
                    schemaVersion: 0,
                },
            });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 1,
                isProduction: true,
                targetSoftwareVersion: 2,
            });

            expect(update?.softwareVersion).to.equal(2);
            expect(update?.specificationVersion).to.be.undefined;
        });

        it("ignores a compliance record with an unsupported schema version", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768/2", createVersionMetadata(2));
            fetchMock.addResponse("/dcl/compliance/compliance-info/65521/32768/2/matter", {
                complianceInfo: {
                    vid: 0xfff1,
                    pid: 0x8000,
                    softwareVersion: 2,
                    certificationType: "matter",
                    history: [],
                    specificationVersion: 0x01040200,
                    schemaVersion: 2,
                },
            });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 1,
                isProduction: true,
                targetSoftwareVersion: 2,
            });

            expect(update?.softwareVersion).to.equal(2);
            expect(update?.specificationVersion).to.be.undefined;
        });

        it("returns undefined when target version is not applicable", async () => {
            const metadata = createVersionMetadata(3, true, true, {
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
            });

            fetchMock.addResponse("/dcl/model/versions/65521/32768/3", metadata);
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            // Current version 1 is outside the applicable range [2, 2]
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 1,
                isProduction: true,
                targetSoftwareVersion: 3,
            });

            expect(update).to.be.undefined;
        });

        it("rejects DCL versions with non-HTTPS OTA URLs", async () => {
            // DCL should never provide non-HTTPS URLs, but we should handle it gracefully
            const metadata = createVersionMetadata(3, true, true, {
                otaUrl: "http://insecure.example.com/ota-v3.bin", // Invalid: not HTTPS
            });

            fetchMock.addResponse("/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/3", metadata);
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: true,
            });

            // Should return undefined because the URL is not HTTPS
            expect(update).to.be.undefined;
        });

        it("rejects DCL versions with file:// protocol URLs", async () => {
            const metadata = createVersionMetadata(2, true, true, {
                otaUrl: "file:///tmp/ota-v2.bin", // Invalid: DCL shouldn't provide file:// URLs
            });

            // Create a custom versions list with only version 2 to avoid querying unmocked version 3
            const customVersionsList = {
                modelVersions: {
                    vid: VendorId(0xfff1),
                    pid: 0x8000,
                    softwareVersions: [2], // Only version 2
                    schemaVersion: 0,
                },
            };

            fetchMock.addResponse("/dcl/model/versions/65521/32768", customVersionsList);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/2", metadata);
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 1,
                isProduction: true,
            });

            // Should return undefined because DCL URLs must be HTTPS
            expect(update).to.be.undefined;
        });

        it("skips stored test-mode files when isProduction is true", async () => {
            // Store a test-mode file from an earlier session
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            fetchMock.addResponse("https://example.com/ota-test.bin", otaImage, { binary: true });
            // Mock Prod DCL to return no applicable updates
            fetchMock.addResponse("/dcl/model/versions/65521/32768", {
                modelVersions: { vid: VendorId(0xfff1), pid: 0x8000, softwareVersions: [], schemaVersion: 0 },
            });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(
                {
                    vid: VendorId(0xfff1),
                    pid: 0x8000,
                    softwareVersion: 3,
                    softwareVersionString: "v3.0.0",
                    cdVersionNumber: 1,
                    softwareVersionValid: true,
                    otaUrl: "https://example.com/ota-test.bin",
                    otaFileSize: otaImage.byteLength,
                    minApplicableSoftwareVersion: 2,
                    maxApplicableSoftwareVersion: 2,
                    schemaVersion: 0,
                    source: "dcl-test",
                },
                true,
            );

            // Even with includeStoredUpdates, a prod-only caller must not get test-mode files surfaced
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: true,
                includeStoredUpdates: true,
            });
            expect(update).to.be.undefined;

            // Explicit test query still returns the stored file
            const testUpdate = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: false,
                includeStoredUpdates: true,
            });
            expect(testUpdate).to.not.be.undefined;
            expect(testUpdate?.source).to.equal("dcl-test");
        });

        it("skips stored local-mode files when isProduction is true", async () => {
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            // Prod DCL returns no applicable updates
            fetchMock.addResponse("/dcl/model/versions/65521/32768", {
                modelVersions: { vid: VendorId(0xfff1), pid: 0x8000, softwareVersions: [], schemaVersion: 0 },
            });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const stream = new ReadableStream({
                start(controller) {
                    controller.enqueue(otaImage);
                    controller.close();
                },
            });
            await service.store(
                stream,
                {
                    vid: VendorId(0xfff1),
                    pid: 0x8000,
                    softwareVersion: 3,
                    softwareVersionString: "v3.0.0",
                    cdVersionNumber: 1,
                    softwareVersionValid: true,
                    otaUrl: "file://local.bin",
                    otaFileSize: otaImage.byteLength,
                    minApplicableSoftwareVersion: 2,
                    maxApplicableSoftwareVersion: 2,
                    schemaVersion: 0,
                    source: "local",
                },
                "local",
            );

            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: true,
                includeStoredUpdates: true,
            });
            expect(update).to.be.undefined;

            const testUpdate = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: false,
                includeStoredUpdates: true,
            });
            expect(testUpdate?.source).to.equal("local");
        });

        it("surfaces stored prod-mode files when isProduction is false", async () => {
            // Enabling test mode means "also include test DCL", not "exclude prod" — stored prod files remain
            // valid upgrade targets even when the caller explicitly requested test-DCL queries.
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            fetchMock.addResponse("https://example.com/ota-prod.bin", otaImage, { binary: true });
            // Test DCL returns no applicable updates
            fetchMock.addResponse("/dcl/model/versions/65521/32768", {
                modelVersions: { vid: VendorId(0xfff1), pid: 0x8000, softwareVersions: [], schemaVersion: 0 },
            });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(
                {
                    vid: VendorId(0xfff1),
                    pid: 0x8000,
                    softwareVersion: 3,
                    softwareVersionString: "v3.0.0",
                    cdVersionNumber: 1,
                    softwareVersionValid: true,
                    otaUrl: "https://example.com/ota-prod.bin",
                    otaFileSize: otaImage.byteLength,
                    minApplicableSoftwareVersion: 2,
                    maxApplicableSoftwareVersion: 2,
                    schemaVersion: 0,
                    source: "dcl-prod",
                },
                true,
            );

            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: false,
                includeStoredUpdates: true,
            });
            expect(update?.source).to.equal("dcl-prod");
            expect(update?.softwareVersion).to.equal(3);
        });
    });

    describe("downloadUpdate", () => {
        it("downloads and validates OTA image successfully", async () => {
            // Create a valid OTA image
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);

            // Mock update info - using DeviceSoftwareVersionModelDclSchema structure
            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota-v3.bin",
                otaFileSize: otaImage.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            // Mock OTA file download
            fetchMock.addResponse("https://example.com/ota-v3.bin", otaImage, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const fileDesignator = await service.downloadUpdate(updateInfo, true);

            // Verify file was created
            expect(fileDesignator.exists()).to.be.true;
            expect(fileDesignator.blobName).to.equal("3");
            expect(fileDesignator.text).to.equal("ota/fff1.8000.prod.3");

            // Verify stored in storage with the correct filename
            const stored = await fileDesignator.openBlob();
            expect(stored).to.not.be.null;
        });

        it("throws error on download failure", async () => {
            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota-v3.bin",
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            fetchMock.addResponse("https://example.com/ota-v3.bin", { error: "Not found" }, { status: 404 });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            await expect(service.downloadUpdate(updateInfo, true)).to.be.rejectedWith(
                OtaUpdateError,
                /Failed to download OTA image/,
            );
        });

        it("throws error on vendor ID mismatch", async () => {
            // Create OTA image with wrong vendor ID
            const otaImage = await createOtaImage(crypto, 0xfff2, 0x8000, 3); // Wrong VID

            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1), // Expected VID
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota-v3.bin",
                otaFileSize: otaImage.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            fetchMock.addResponse("https://example.com/ota-v3.bin", otaImage, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            await expect(service.downloadUpdate(updateInfo, true)).to.be.rejectedWith(
                OtaUpdateError,
                /vendor ID mismatch/,
            );
        });

        it("throws error on product ID mismatch", async () => {
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8001, 3); // Wrong PID

            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000, // Expected PID
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota-v3.bin",
                otaFileSize: otaImage.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            fetchMock.addResponse("https://example.com/ota-v3.bin", otaImage, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            await expect(service.downloadUpdate(updateInfo, true)).to.be.rejectedWith(
                OtaUpdateError,
                /product ID mismatch/,
            );
        });

        it("throws error on software version mismatch", async () => {
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 4); // Wrong version

            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3, // Expected version
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota-v3.bin",
                otaFileSize: otaImage.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            fetchMock.addResponse("https://example.com/ota-v3.bin", otaImage, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            await expect(service.downloadUpdate(updateInfo, true)).to.be.rejectedWith(
                OtaUpdateError,
                /software version mismatch/,
            );
        });

        it("validates OTA image digest", async () => {
            // Create OTA image with wrong payload to cause digest mismatch
            const writer = new DataWriter(Endian.Little);
            writer.writeUInt32(0x1beef11e);
            writer.writeUInt64(100n); // Wrong size
            writer.writeUInt32(10);
            writer.writeByteArray(new Uint8Array(90)); // Garbage data
            const badOtaImage = writer.toByteArray();

            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota-v3.bin",
                otaFileSize: badOtaImage.length,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            fetchMock.addResponse("https://example.com/ota-v3.bin", badOtaImage, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            await expect(service.downloadUpdate(updateInfo, true)).to.be.rejected;
        });

        it("errors when trying to download file:// protocol for local files", async () => {
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);

            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "file:///tmp/ota-v3.bin",
                otaFileSize: otaImage.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            // Mock file:// URL
            fetchMock.addResponse("file:///tmp/ota-v3.bin", otaImage, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            await expect(service.downloadUpdate(updateInfo, true)).to.be.rejectedWith(/Unsupported protocol "file:"/);
        });

        it("reuses existing valid OTA file instead of re-downloading", async () => {
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);

            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota-v3.bin",
                otaFileSize: otaImage.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            // First download
            fetchMock.addResponse("https://example.com/ota-v3.bin", otaImage, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            const fileDesignator1 = await service.downloadUpdate(updateInfo, true);
            expect(fileDesignator1.exists()).to.be.true;

            // Clear fetch mock to ensure no new download
            fetchMock.clearResponses();

            // Second call should reuse existing file without downloading
            const fileDesignator2 = await service.downloadUpdate(updateInfo, false);
            expect(fileDesignator2.exists()).to.be.true;
            expect(fileDesignator2.text).to.equal(fileDesignator1.text);

            // Verify no additional fetch was made
            const callLog = fetchMock.getCallLog();
            expect(callLog.length).to.equal(1); // Only the first download
        });

        it("throws error for unsupported protocols", async () => {
            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "ftp://example.com/ota-v3.bin", // Unsupported protocol
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            const service = new DclOtaUpdateService(environment);

            await expect(service.downloadUpdate(updateInfo, true)).to.be.rejectedWith(
                OtaUpdateError,
                /Unsupported protocol "ftp:" in OTA URL/,
            );
        });

        it("throws error for invalid URLs", async () => {
            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "not-a-valid-url", // Invalid URL
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            const service = new DclOtaUpdateService(environment);

            await expect(service.downloadUpdate(updateInfo, true)).to.be.rejectedWith(
                OtaUpdateError,
                /Invalid OTA URL/,
            );
        });
    });

    describe("integration", () => {
        it("checks for update and downloads it", async () => {
            // Create OTA image first to get correct size and checksum
            const otaResult = await OtaImageWriter.create(crypto, {
                vendorId: 0xfff1,
                productId: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                payload: new Uint8Array([0x01, 0x02, 0x03, 0x04]),
            });
            const otaImage = otaResult.image;

            // Create metadata with correct OTA file size and checksum
            const metadata = createVersionMetadata(3, true, true, {
                otaFileSize: String(otaImage.byteLength),
                otaChecksum: otaResult.fullFileChecksum,
                otaChecksumType: HashAlgorithmId[otaResult.fullFileChecksumType],
            });

            // Mock version check
            fetchMock.addResponse("/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/3", metadata);
            fetchMock.addResponse("https://example.com/ota-v3.bin", otaImage, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            // Check for update
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: true,
            });
            expect(update).to.not.be.undefined;
            expect(update?.otaFileSize).to.equal(BigInt(otaImage.byteLength));

            // Download and validate
            const fileDesignator = await service.downloadUpdate(update!, true);

            expect(fileDesignator.exists()).to.be.true;
            expect(fileDesignator.blobName).to.equal("3");
            expect(fileDesignator.text).to.equal("ota/fff1.8000.prod.3");
        });

        it("rejects an unsupported OTA checksum type with an OtaUpdateError", async () => {
            const otaResult = await OtaImageWriter.create(crypto, {
                vendorId: 0xfff1,
                productId: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                payload: new Uint8Array([0x01, 0x02, 0x03, 0x04]),
            });
            const otaImage = otaResult.image;

            const metadata = createVersionMetadata(3, true, true, {
                otaFileSize: String(otaImage.byteLength),
                otaChecksum: otaResult.fullFileChecksum,
                otaChecksumType: 99, // not in the IANA NI registry subset matter.js supports
            });

            fetchMock.addResponse("/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/3", metadata);
            fetchMock.addResponse("https://example.com/ota-v3.bin", otaImage, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: true,
            });

            await expect(service.downloadUpdate(update!, true)).to.be.rejectedWith(
                OtaUpdateError,
                /Unsupported OTA checksum type/,
            );
        });
    });

    describe("find", () => {
        it("lists all stored OTA images", async () => {
            const otaImage1 = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            const otaImage2 = await createOtaImage(crypto, 0xfff1, 0x8001, 2);
            const otaImage3 = await createOtaImage(crypto, 0xfff2, 0x8000, 1);

            // Download multiple images
            const updateInfo1: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota1.bin",
                otaFileSize: otaImage1.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            const updateInfo2: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8001,
                softwareVersion: 2,
                softwareVersionString: "v2.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota2.bin",
                otaFileSize: otaImage2.byteLength,
                minApplicableSoftwareVersion: 1,
                maxApplicableSoftwareVersion: 1,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            const updateInfo3: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff2),
                pid: 0x8000,
                softwareVersion: 1,
                softwareVersionString: "v1.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota3.bin",
                otaFileSize: otaImage3.byteLength,
                minApplicableSoftwareVersion: 0,
                maxApplicableSoftwareVersion: 0,
                schemaVersion: 0,
                source: "dcl-test",
            };

            fetchMock.addResponse("https://example.com/ota1.bin", otaImage1, { binary: true });
            fetchMock.addResponse("https://example.com/ota2.bin", otaImage2, { binary: true });
            fetchMock.addResponse("https://example.com/ota3.bin", otaImage3, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo1);
            await service.downloadUpdate(updateInfo2);
            await service.downloadUpdate(updateInfo3); // Test mode

            // List all
            const allUpdates = await service.find({});
            expect(allUpdates.length).to.equal(3);

            // Filter by vendor
            const vendor1Updates = await service.find({ vendorId: 0xfff1 });
            expect(vendor1Updates.length).to.equal(2);

            // Filter by vendor and product
            const specificProduct = await service.find({ vendorId: 0xfff1, productId: 0x8000 });
            expect(specificProduct.length).to.equal(1);
            expect(specificProduct[0].vendorId).to.equal(0xfff1);
            expect(specificProduct[0].productId).to.equal(0x8000);

            // Filter by mode
            const testModeUpdates = await service.find({ isProduction: false });
            expect(testModeUpdates.length).to.equal(1);
            expect(testModeUpdates[0].vendorId).to.equal(0xfff2);
        });

        it("returns empty array when no updates are stored", async () => {
            const service = new DclOtaUpdateService(environment);
            const updates = await service.find({});
            expect(updates).to.be.an("array");
            expect(updates.length).to.equal(0);
        });

        it("filters by mode using new mode parameter", async () => {
            const otaImage1 = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            const otaImage2 = await createOtaImage(crypto, 0xfff1, 0x8000, 3);

            fetchMock.addResponse("https://example.com/ota1.bin", otaImage1, { binary: true });
            fetchMock.addResponse("https://example.com/ota2.bin", otaImage2, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            await service.downloadUpdate(
                {
                    vid: VendorId(0xfff1),
                    pid: 0x8000,
                    softwareVersion: 3,
                    softwareVersionString: "v3.0.0",
                    cdVersionNumber: 1,
                    softwareVersionValid: true,
                    otaUrl: "https://example.com/ota1.bin",
                    otaFileSize: otaImage1.byteLength,
                    minApplicableSoftwareVersion: 2,
                    maxApplicableSoftwareVersion: 2,
                    schemaVersion: 0,
                    source: "dcl-prod",
                },
                true,
            );

            await service.downloadUpdate(
                {
                    vid: VendorId(0xfff1),
                    pid: 0x8000,
                    softwareVersion: 3,
                    softwareVersionString: "v3.0.0",
                    cdVersionNumber: 1,
                    softwareVersionValid: true,
                    otaUrl: "https://example.com/ota2.bin",
                    otaFileSize: otaImage2.byteLength,
                    minApplicableSoftwareVersion: 2,
                    maxApplicableSoftwareVersion: 2,
                    schemaVersion: 0,
                    source: "dcl-test",
                },
                true,
            );

            // Store a local file
            const localImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            const stream = new ReadableStream({
                start(controller) {
                    controller.enqueue(localImage);
                    controller.close();
                },
            });
            await service.store(
                stream,
                {
                    vid: VendorId(0xfff1),
                    pid: 0x8000,
                    softwareVersion: 3,
                    softwareVersionString: "v3.0.0",
                    cdVersionNumber: 1,
                    softwareVersionValid: true,
                    otaUrl: "file://local",
                    minApplicableSoftwareVersion: 2,
                    maxApplicableSoftwareVersion: 2,
                    schemaVersion: 0,
                    source: "local",
                },
                "local",
            );

            // Filter with new mode param
            expect((await service.find({ mode: "prod" })).length).to.equal(1);
            expect((await service.find({ mode: "test" })).length).to.equal(1);
            expect((await service.find({ mode: "local" })).length).to.equal(1);
            expect((await service.find({})).length).to.equal(3);

            // isProduction backward compat: false returns test + local
            const nonProd = await service.find({ isProduction: false });
            expect(nonProd.length).to.equal(2);
            expect(nonProd.map(u => u.mode).sort()).to.deep.equal(["local", "test"]);
        });
    });

    describe("delete", () => {
        beforeEach(async () => {
            // Store some test images
            const otaImage1 = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            const otaImage2 = await createOtaImage(crypto, 0xfff1, 0x8001, 2);

            const updateInfo1: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota1.bin",
                otaFileSize: otaImage1.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            const updateInfo2: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8001,
                softwareVersion: 2,
                softwareVersionString: "v2.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota2.bin",
                otaFileSize: otaImage2.byteLength,
                minApplicableSoftwareVersion: 1,
                maxApplicableSoftwareVersion: 1,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            fetchMock.addResponse("https://example.com/ota1.bin", otaImage1, { binary: true });
            fetchMock.addResponse("https://example.com/ota2.bin", otaImage2, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo1, true);
            await service.downloadUpdate(updateInfo2, true);
        });

        it("deletes specific OTA file by filename", async () => {
            const service = new DclOtaUpdateService(environment);

            const countBefore = (await service.find({})).length;
            expect(countBefore).to.equal(2);

            expect(await service.delete({ filename: "fff1.8000.prod.3" })).to.equal(1);

            const countAfter = (await service.find({})).length;
            expect(countAfter).to.equal(1);

            const remaining = await service.find({});
            expect(remaining[0].productId).to.equal(0x8001);
        });

        it("deletes specific product file", async () => {
            const service = new DclOtaUpdateService(environment);

            await service.delete({ vendorId: 0xfff1, productId: 0x8000, isProduction: true });

            const remaining = await service.find({});
            expect(remaining.length).to.equal(1);
            expect(remaining[0].productId).to.equal(0x8001);
        });

        it("deletes all files for a vendor", async () => {
            const service = new DclOtaUpdateService(environment);

            const deleted = await service.delete({ vendorId: 0xfff1, isProduction: true });
            expect(deleted).to.equal(2);

            const remaining = await service.find({});
            expect(remaining.length).to.equal(0);
        });

        it("does not throw error when file not found with correct pattern", async () => {
            const service = new DclOtaUpdateService(environment);

            expect(await service.delete({ filename: "0.0.test.1" })).equal(0);
        });

        it("throws error when file not found with invalid pattern", async () => {
            const service = new DclOtaUpdateService(environment);

            await expect(service.delete({ filename: "nonexistent" })).to.be.rejectedWith(/Invalid OTA filename format/);
        });

        it("throws no error when specific product not found", async () => {
            const service = new DclOtaUpdateService(environment);

            expect(await service.delete({ vendorId: 0xfff1, productId: 0x9999, isProduction: true })).equal(0);
        });

        it("deletes specific version by filename", async () => {
            const service = new DclOtaUpdateService(environment);

            // We have fff1.8000.prod.3 and fff1.8001.prod.2 from beforeEach
            expect(await service.delete({ filename: "fff1.8000.prod.3" })).to.equal(1);

            const remaining = await service.find({});
            expect(remaining.length).to.equal(1);
            expect(remaining[0].productId).to.equal(0x8001);
        });

        it("deletes all versions for a mode", async () => {
            // Store a second version for the same vid/pid
            const otaImage4 = await createOtaImage(crypto, 0xfff1, 0x8000, 4);
            fetchMock.addResponse("https://example.com/ota4.bin", otaImage4, { binary: true });

            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(
                {
                    vid: VendorId(0xfff1),
                    pid: 0x8000,
                    softwareVersion: 4,
                    softwareVersionString: "v4.0.0",
                    cdVersionNumber: 1,
                    softwareVersionValid: true,
                    otaUrl: "https://example.com/ota4.bin",
                    otaFileSize: otaImage4.byteLength,
                    minApplicableSoftwareVersion: 3,
                    maxApplicableSoftwareVersion: 3,
                    schemaVersion: 0,
                    source: "dcl-prod",
                },
                true,
            );

            // Should have 3 files total (v3 + v4 for 8000, v2 for 8001)
            expect((await service.find({})).length).to.equal(3);

            // Delete all prod versions for fff1/8000
            const deleted = await service.delete({ vendorId: 0xfff1, productId: 0x8000, mode: "prod" });
            expect(deleted).to.equal(2);

            // Only the 8001 file should remain
            const remaining = await service.find({});
            expect(remaining.length).to.equal(1);
            expect(remaining[0].productId).to.equal(0x8001);
        });
    });

    describe("force download", () => {
        it("re-downloads file when force is true", async () => {
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);

            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota-v3.bin",
                otaFileSize: otaImage.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            fetchMock.addResponse("https://example.com/ota-v3.bin", otaImage, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            // First download
            const fileDesignator1 = await service.downloadUpdate(updateInfo);
            expect(fileDesignator1.exists()).to.be.true;

            const callCountAfterFirst = fetchMock.getCallLog().length;

            // Second download without force - should reuse
            await service.downloadUpdate(updateInfo, false);
            expect(fetchMock.getCallLog().length).to.equal(callCountAfterFirst); // No new download

            // Third download with force - should re-download
            await service.downloadUpdate(updateInfo, true);
            expect(fetchMock.getCallLog().length).to.be.greaterThan(callCountAfterFirst); // New download occurred
        });
    });

    describe("fileDesignatorForUpdate", () => {
        it("returns file designator for existing file", async () => {
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);

            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota-v3.bin",
                otaFileSize: otaImage.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            fetchMock.addResponse("https://example.com/ota-v3.bin", otaImage, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo, true);

            const fileDesignator = await service.fileDesignatorForUpdate("fff1.8000.prod.3");
            expect(fileDesignator).to.not.be.undefined;
            expect(fileDesignator.blobName).to.equal("3");
            expect(fileDesignator.text).to.equal("ota/fff1.8000.prod.3");
            expect(await fileDesignator.exists()).to.be.true;
        });

        it("throws error for non-existent file with invalid pattern", async () => {
            const service = new DclOtaUpdateService(environment);

            await expect(service.fileDesignatorForUpdate("nonexistent")).to.be.rejectedWith(
                /Invalid OTA filename format/,
            );
        });

        it("throws error for non-existent file with valid pattern", async () => {
            const service = new DclOtaUpdateService(environment);

            await expect(service.fileDesignatorForUpdate("0.0.test.1")).to.be.rejectedWith(/OTA file not found/);
        });
    });

    describe("stored specification version", () => {
        async function storedUpdate(specificationVersion?: number) {
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            fetchMock.addResponse("https://example.com/ota3.bin", otaImage, { binary: true });
            const updateInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota3.bin",
                otaFileSize: otaImage.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                specificationVersion,
                schemaVersion: 0,
                source: "dcl-prod",
            };
            return updateInfo;
        }

        it("keeps the specification version of a stored image", async () => {
            const updateInfo = await storedUpdate(0x01040200);
            fetchMock.install();
            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo, true);

            const [entry] = await service.find({ vendorId: 0xfff1, productId: 0x8000 });
            expect(entry.specificationVersion).to.equal(0x01040200);

            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                includeStoredUpdates: true,
                isProduction: true,
            });
            expect(update?.softwareVersion).to.equal(3);
            expect(update?.specificationVersion).to.equal(0x01040200);
        });

        it("drops the specification version when an image is stored again without one", async () => {
            const updateInfo = await storedUpdate(0x01040200);
            fetchMock.install();
            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo, true);
            await service.downloadUpdate({ ...updateInfo, specificationVersion: undefined }, true);

            const [entry] = await service.find({ vendorId: 0xfff1, productId: 0x8000 });
            expect(entry.specificationVersion).to.be.undefined;
        });

        it("records the specification version when an already stored image is reused", async () => {
            const updateInfo = await storedUpdate();
            fetchMock.install();
            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo, true);
            await service.downloadUpdate({ ...updateInfo, specificationVersion: 0x01040200 });

            const [entry] = await service.find({ vendorId: 0xfff1, productId: 0x8000 });
            expect(entry.specificationVersion).to.equal(0x01040200);
        });

        it("does not store an invalid specification version", async () => {
            const updateInfo = await storedUpdate(0);
            fetchMock.install();
            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo, true);

            expect(await service.storage.blobDriver.has(["meta", "fff1", "8000", "prod"], "3")).to.be.false;
        });

        it("removes unreadable metadata when reading it", async () => {
            const updateInfo = await storedUpdate(0x01040200);
            fetchMock.install();
            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo, true);
            const { blobDriver } = service.storage;
            await blobDriver.writeBlobFromStream(
                ["meta", "fff1", "8000", "prod"],
                "3",
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode("not json"));
                        controller.close();
                    },
                }),
            );

            const [entry] = await service.find({ vendorId: 0xfff1, productId: 0x8000 });

            expect(entry.specificationVersion).to.be.undefined;
            expect(await blobDriver.has(["meta", "fff1", "8000", "prod"], "3")).to.be.false;
        });

        it("removes the specification version when a forced download replaces the image and fails", async () => {
            const updateInfo = await storedUpdate(0x01040200);
            fetchMock.addResponse("https://example.com/broken.bin", "gone", { status: 404 });
            fetchMock.install();
            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo, true);

            await expect(
                service.downloadUpdate({ ...updateInfo, otaUrl: "https://example.com/broken.bin" }, true),
            ).to.be.rejectedWith(OtaUpdateError);

            expect(await service.storage.blobDriver.has(["meta", "fff1", "8000", "prod"], "3")).to.be.false;
        });

        it("removes the specification version with the stored image", async () => {
            const updateInfo = await storedUpdate(0x01040200);
            fetchMock.install();
            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo, true);

            const { blobDriver } = service.storage;
            expect(await blobDriver.has(["meta", "fff1", "8000", "prod"], "3")).to.be.true;

            expect(await service.delete({ filename: "fff1.8000.prod.3" })).to.equal(1);

            expect(await blobDriver.has(["meta", "fff1", "8000", "prod"], "3")).to.be.false;
        });

        it("removes the specification version when all versions of a mode are deleted", async () => {
            const updateInfo = await storedUpdate(0x01040200);
            fetchMock.install();
            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo, true);

            expect(await service.delete({ vendorId: 0xfff1, productId: 0x8000, mode: "prod" })).to.equal(1);

            expect(await service.storage.blobDriver.has(["meta", "fff1", "8000", "prod"], "3")).to.be.false;
        });

        it("removes the specification version when all files of a vendor are deleted", async () => {
            const updateInfo = await storedUpdate(0x01040200);
            fetchMock.install();
            const service = new DclOtaUpdateService(environment);
            await service.downloadUpdate(updateInfo, true);

            expect(await service.delete({ vendorId: 0xfff1 })).to.equal(1);

            expect(await service.storage.blobDriver.has(["meta", "fff1", "8000", "prod"], "3")).to.be.false;
        });

        it("takes the specification version for a local image from the options", async () => {
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            fetchMock.install();
            const service = new DclOtaUpdateService(environment);
            const streamOf = () =>
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(otaImage);
                        controller.close();
                    },
                });
            const updateInfo = await service.updateInfoFromStream(streamOf(), "file://local.bin", {
                specificationVersion: 0x01060100,
            });
            await service.store(streamOf(), updateInfo, "local");

            const [entry] = await service.find({ vendorId: 0xfff1, productId: 0x8000 });
            expect(entry.specificationVersion).to.equal(0x01060100);
        });
    });

    describe("version-keyed storage", () => {
        it("stores multiple versions for same vid/pid/mode", async () => {
            const otaImage3 = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            const otaImage4 = await createOtaImage(crypto, 0xfff1, 0x8000, 4);

            fetchMock.addResponse("https://example.com/ota3.bin", otaImage3, { binary: true });
            fetchMock.addResponse("https://example.com/ota4.bin", otaImage4, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            const updateInfo3: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota3.bin",
                otaFileSize: otaImage3.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            const updateInfo4: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 4,
                softwareVersionString: "v4.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/ota4.bin",
                otaFileSize: otaImage4.byteLength,
                minApplicableSoftwareVersion: 3,
                maxApplicableSoftwareVersion: 3,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            await service.downloadUpdate(updateInfo3, true);
            await service.downloadUpdate(updateInfo4, true);

            const updates = await service.find({ vendorId: 0xfff1, productId: 0x8000 });
            expect(updates.length).to.equal(2);
            expect(updates.map(u => u.softwareVersion).sort()).to.deep.equal([3, 4]);
        });

        it("stores files with three different modes", async () => {
            const otaImageProd = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            const otaImageTest = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            const otaImageLocal = await createOtaImage(crypto, 0xfff1, 0x8000, 3);

            fetchMock.addResponse("https://example.com/prod.bin", otaImageProd, { binary: true });
            fetchMock.addResponse("https://example.com/test.bin", otaImageTest, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);

            const baseInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "https://example.com/prod.bin",
                otaFileSize: otaImageProd.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "dcl-prod",
            };

            // Store as prod
            await service.downloadUpdate(baseInfo, true);

            // Store as test
            await service.downloadUpdate(
                { ...baseInfo, otaUrl: "https://example.com/test.bin", source: "dcl-test" },
                true,
            );

            // Store as local
            const stream = new ReadableStream({
                start(controller) {
                    controller.enqueue(otaImageLocal);
                    controller.close();
                },
            });
            await service.store(stream, baseInfo, "local");

            // All three should be findable
            const all = await service.find({ vendorId: 0xfff1, productId: 0x8000 });
            expect(all.length).to.equal(3);

            const modes = all.map(u => u.mode).sort();
            expect(modes).to.deep.equal(["local", "prod", "test"]);

            // Filter by mode
            const prodOnly = await service.find({ vendorId: 0xfff1, productId: 0x8000, mode: "prod" });
            expect(prodOnly.length).to.equal(1);
            expect(prodOnly[0].mode).to.equal("prod");

            const localOnly = await service.find({ vendorId: 0xfff1, productId: 0x8000, mode: "local" });
            expect(localOnly.length).to.equal(1);
            expect(localOnly[0].mode).to.equal("local");
        });

        it("store() accepts boolean for backward compatibility", async () => {
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            const service = new DclOtaUpdateService(environment);

            const baseInfo: DeviceSoftwareVersionModelDclSchemaWithSource = {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion: 3,
                softwareVersionString: "v3.0.0",
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: "file://test",
                otaFileSize: otaImage.byteLength,
                minApplicableSoftwareVersion: 2,
                maxApplicableSoftwareVersion: 2,
                schemaVersion: 0,
                source: "local",
            };

            // Store with boolean true (should map to "prod")
            const stream1 = new ReadableStream({
                start(controller) {
                    controller.enqueue(otaImage);
                    controller.close();
                },
            });
            await service.store(stream1, baseInfo, true);

            const prodUpdates = await service.find({ mode: "prod" });
            expect(prodUpdates.length).to.equal(1);

            // Store with boolean false (should map to "test")
            const stream2 = new ReadableStream({
                start(controller) {
                    controller.enqueue(otaImage);
                    controller.close();
                },
            });
            await service.store(stream2, baseInfo, false);

            const testUpdates = await service.find({ mode: "test" });
            expect(testUpdates.length).to.equal(1);
        });
    });

    describe("migration", () => {
        let testBlobHandle: BlobStorageHandle | undefined;

        afterEach(async () => {
            await testBlobHandle?.close();
            testBlobHandle = undefined;
        });

        async function writeBlobToStorage(contexts: string[], key: string, data: Bytes) {
            if (!testBlobHandle) {
                testBlobHandle = await environment.get(StorageService).openBlobStorage("ota");
            }
            const stream = new ReadableStream<Bytes>({
                start(controller) {
                    controller.enqueue(data);
                    controller.close();
                },
            });
            await testBlobHandle.driver.writeBlobFromStream(contexts, key, stream);
        }

        it("migrates old bare keys to version-keyed format", async () => {
            // Pre-populate blob storage with old-format data
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);

            // Write directly to blob storage in old format: bin/fff1/8000/prod
            await writeBlobToStorage(["bin", "fff1", "8000"], "prod", otaImage);

            // Creating the service triggers migration
            const service = new DclOtaUpdateService(environment);
            await service.construction;

            // Should find the migrated entry with version key
            const updates = await service.find({ vendorId: 0xfff1, productId: 0x8000 });
            expect(updates.length).to.equal(1);
            expect(updates[0].softwareVersion).to.equal(3);
            expect(updates[0].mode).to.equal("prod");
            expect(updates[0].filename).to.equal("fff1.8000.prod.3");
        });

        it("migrates test mode bare keys", async () => {
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 2);

            // Write in old format: bin/fff1/8000/test
            await writeBlobToStorage(["bin", "fff1", "8000"], "test", otaImage);

            const service = new DclOtaUpdateService(environment);
            await service.construction;

            const updates = await service.find({ vendorId: 0xfff1, productId: 0x8000 });
            expect(updates.length).to.equal(1);
            expect(updates[0].softwareVersion).to.equal(2);
            expect(updates[0].mode).to.equal("test");
        });

        it("handles corrupt files during migration gracefully", async () => {
            // Write garbage data in old format
            await writeBlobToStorage(["bin", "fff1", "8000"], "prod", new Uint8Array([0x00, 0x01, 0x02]));

            // Service should start without error
            const service = new DclOtaUpdateService(environment);
            await service.construction;

            // Corrupt file should be deleted, no entries found
            const updates = await service.find({ vendorId: 0xfff1, productId: 0x8000 });
            expect(updates.length).to.equal(0);
        });

        it("leaves already-migrated storage untouched", async () => {
            // Store via the service (creates new-format entries)
            const otaImage = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            fetchMock.addResponse("https://example.com/ota.bin", otaImage, { binary: true });
            fetchMock.install();

            const service1 = new DclOtaUpdateService(environment);
            await service1.downloadUpdate(
                {
                    vid: VendorId(0xfff1),
                    pid: 0x8000,
                    softwareVersion: 3,
                    softwareVersionString: "v3.0.0",
                    cdVersionNumber: 1,
                    softwareVersionValid: true,
                    otaUrl: "https://example.com/ota.bin",
                    otaFileSize: otaImage.byteLength,
                    minApplicableSoftwareVersion: 2,
                    maxApplicableSoftwareVersion: 2,
                    schemaVersion: 0,
                    source: "dcl-prod",
                },
                true,
            );

            // Create a second service instance (triggers migration again)
            const service2 = new DclOtaUpdateService(environment);
            await service2.construction;

            // Should still find exactly one entry
            const updates = await service2.find({ vendorId: 0xfff1, productId: 0x8000 });
            expect(updates.length).to.equal(1);
            expect(updates[0].softwareVersion).to.equal(3);
        });
    });

    describe("custom DCL config", () => {
        it("uses custom production config for prod queries", async () => {
            fetchMock.addResponse("custom-prod.dcl/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("custom-prod.dcl/dcl/model/versions/65521/32768/3", createVersionMetadata(3));
            fetchMock.install();

            const service = new DclOtaUpdateService(environment, {
                productionDclConfig: { url: "https://custom-prod.dcl" },
            });
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: true,
            });

            expect(update).to.not.be.undefined;
            expect(update?.softwareVersion).to.equal(3);

            const callLog = fetchMock.getCallLog();
            expect(callLog.every(call => call.url.includes("custom-prod.dcl"))).to.be.true;
            expect(callLog.some(call => call.url.includes("on.dcl.csa-iot.org"))).to.be.false;
        });

        it("uses custom test config for test queries", async () => {
            // Production query returns nothing
            fetchMock.addResponse(
                "on.dcl.csa-iot.org/dcl/model/versions/65521/32768",
                { code: 5, message: "Not found", details: [] },
                { status: 404 },
            );

            // Custom test DCL
            fetchMock.addResponse("custom-test.dcl/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("custom-test.dcl/dcl/model/versions/65521/32768/3", createVersionMetadata(3));
            fetchMock.install();

            const service = new DclOtaUpdateService(environment, {
                testDclConfig: { url: "https://custom-test.dcl" },
            });
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: false,
            });

            expect(update).to.not.be.undefined;
            expect(update?.softwareVersion).to.equal(3);

            const callLog = fetchMock.getCallLog();
            expect(callLog.some(call => call.url.includes("custom-test.dcl"))).to.be.true;
            expect(callLog.some(call => call.url.includes("on.test-net.dcl.csa-iot.org"))).to.be.false;
        });

        it("uses defaults when no options provided", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/3", createVersionMetadata(3));
            fetchMock.install();

            const service = new DclOtaUpdateService(environment);
            const update = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                isProduction: true,
            });

            expect(update).to.not.be.undefined;

            const callLog = fetchMock.getCallLog();
            expect(callLog.some(call => call.url.includes("on.dcl.csa-iot.org"))).to.be.true;
        });
    });

    describe("offline", () => {
        function updateInfoFor(softwareVersion: number): DeviceSoftwareVersionModelDclSchemaWithSource {
            return {
                vid: VendorId(0xfff1),
                pid: 0x8000,
                softwareVersion,
                softwareVersionString: `v${softwareVersion}.0.0`,
                cdVersionNumber: 1,
                softwareVersionValid: true,
                otaUrl: `https://example.com/ota-v${softwareVersion}.bin`,
                minApplicableSoftwareVersion: softwareVersion - 1,
                maxApplicableSoftwareVersion: softwareVersion - 1,
                schemaVersion: 0,
                source: "dcl-prod",
            };
        }

        function streamOf(image: Bytes) {
            return new ReadableStream({
                start(controller) {
                    controller.enqueue(image);
                    controller.close();
                },
            });
        }

        async function storedV3Service(offline = true) {
            const image = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            const info = updateInfoFor(3);
            const service = new DclOtaUpdateService(environment, { offline });
            await service.store(streamOf(image), info, "prod");
            return { service, info };
        }

        it("asks the DCL nothing and finds only stored updates", async () => {
            fetchMock.addResponse("/dcl/model/versions/65521/32768", mockVersionsList);
            fetchMock.addResponse("/dcl/model/versions/65521/32768/3", createVersionMetadata(3));
            fetchMock.install();

            const { service } = await storedV3Service();

            const stored = await service.checkForUpdate({
                vendorId: 0xfff1,
                productId: 0x8000,
                currentSoftwareVersion: 2,
                includeStoredUpdates: true,
            });
            expect(stored?.softwareVersion).equal(3);
            expect(stored?.source).equal("dcl-prod");

            expect(
                await service.checkForUpdate({ vendorId: 0xfff1, productId: 0x8000, currentSoftwareVersion: 2 }),
            ).equal(undefined);
            expect(fetchMock.getCallLog()).deep.equal([]);
        });

        it("serves a stored image and downloads none it lacks", async () => {
            const missing = await createOtaImage(crypto, 0xfff1, 0x8000, 4);
            fetchMock.addResponse("https://example.com/ota-v4.bin", missing, { binary: true });
            fetchMock.install();

            const { service, info } = await storedV3Service();

            expect((await service.downloadUpdate(info)).text).equal("ota/fff1.8000.prod.3");
            await expect(service.downloadUpdate(updateInfoFor(4))).rejectedWith(OtaUpdateError, /offline/);
            expect(fetchMock.getCallLog()).deep.equal([]);
        });

        it("keeps a stored image when a forced download is refused", async () => {
            const image = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            fetchMock.addResponse("https://example.com/ota-v3.bin", image, { binary: true });
            fetchMock.install();

            const { service, info } = await storedV3Service();

            await expect(service.downloadUpdate(info, true)).rejectedWith(OtaUpdateError, /stored image is kept/);
            expect((await service.find({ vendorId: 0xfff1, productId: 0x8000 })).map(e => e.filename)).deep.equal([
                "fff1.8000.prod.3",
            ]);
            expect(fetchMock.getCallLog()).deep.equal([]);
        });

        it("removes a stored image that fails validation and downloads none", async () => {
            const image = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            fetchMock.addResponse("https://example.com/ota-v3.bin", image, { binary: true });
            fetchMock.install();

            const { service, info } = await storedV3Service();

            await expect(service.downloadUpdate({ ...info, otaChecksum: "x", otaChecksumType: 99 })).rejectedWith(
                OtaUpdateError,
                "No valid OTA image fff1.8000.prod.3 (v3.0.0) is stored and the service is offline, so none is downloaded",
            );
            expect(await service.find({ vendorId: 0xfff1, productId: 0x8000 })).deep.equal([]);
            expect(fetchMock.getCallLog()).deep.equal([]);
        });

        for (const [kind, readError] of [
            ["storage error", new StorageError("read failed")],
            ["I/O error", new TypeError("stream failed")],
        ] as const) {
            /** Fail the next read of a stored image with `readError`. */
            function failNextRead() {
                const { openBlob } = PersistedFileDesignator.prototype;
                PersistedFileDesignator.prototype.openBlob = () => {
                    PersistedFileDesignator.prototype.openBlob = openBlob;
                    return Promise.reject(readError);
                };
                return () => (PersistedFileDesignator.prototype.openBlob = openBlob);
            }

            it(`keeps a stored image it cannot read (${kind})`, async () => {
                const image = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
                fetchMock.addResponse("https://example.com/ota-v3.bin", image, { binary: true });
                fetchMock.install();

                const { service, info } = await storedV3Service();

                const restore = failNextRead();
                try {
                    await expect(service.downloadUpdate(info)).rejectedWith(
                        OtaUpdateError,
                        "Cannot read stored OTA image fff1.8000.prod.3 (v3.0.0) to validate it and the service is offline; the stored image is kept",
                    );
                } finally {
                    restore();
                }
                expect((await service.find({ vendorId: 0xfff1, productId: 0x8000 })).map(e => e.filename)).deep.equal([
                    "fff1.8000.prod.3",
                ]);
                expect(fetchMock.getCallLog()).deep.equal([]);
            });

            it(`online, replaces a stored image it cannot read (${kind})`, async () => {
                const image = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
                fetchMock.addResponse("https://example.com/ota-v3.bin", image, { binary: true });
                fetchMock.install();

                const { service, info } = await storedV3Service(false);

                const restore = failNextRead();
                try {
                    expect((await service.downloadUpdate(info)).text).equal("ota/fff1.8000.prod.3");
                } finally {
                    restore();
                }
                expect(fetchMock.getCallLog().map(({ url }) => url)).deep.equal(["https://example.com/ota-v3.bin"]);
            });

            it(`online, removes a stored image it cannot read even when no replacement arrives (${kind})`, async () => {
                fetchMock.addResponse("https://example.com/ota-v3.bin", {}, { status: 404 });
                fetchMock.install();

                const { service, info } = await storedV3Service(false);

                const restore = failNextRead();
                try {
                    await expect(service.downloadUpdate(info)).rejectedWith(OtaUpdateError);
                } finally {
                    restore();
                }
                expect(await service.find({ vendorId: 0xfff1, productId: 0x8000 })).deep.equal([]);
            });
        }

        it("keeps a stored image that fails validation when forced", async () => {
            const image = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            fetchMock.addResponse("https://example.com/ota-v3.bin", image, { binary: true });
            fetchMock.install();

            const { service, info } = await storedV3Service();

            await expect(service.downloadUpdate({ ...info, otaChecksum: "x", otaChecksumType: 99 }, true)).rejectedWith(
                OtaUpdateError,
                /stored image is kept/,
            );
            expect((await service.find({ vendorId: 0xfff1, productId: 0x8000 })).map(e => e.filename)).deep.equal([
                "fff1.8000.prod.3",
            ]);
            expect(fetchMock.getCallLog()).deep.equal([]);
        });

        it("reads no image from a URL", async () => {
            const image = await createOtaImage(crypto, 0xfff1, 0x8000, 3);
            fetchMock.addResponse("https://example.com/ota-v3.bin", image, { binary: true });
            fetchMock.install();

            const service = new DclOtaUpdateService(environment, { offline: true });

            await expect(service.createUpdateInfoFromFile("https://example.com/ota-v3.bin")).rejectedWith(
                OtaUpdateError,
                /offline/,
            );
            expect(fetchMock.getCallLog()).deep.equal([]);
        });
    });
});
