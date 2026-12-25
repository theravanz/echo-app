package com.theravanz.echo_tauri.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EchoMediaStoreTest {

    @Test
    fun parseMediaId_acceptsOnlyStrictAndroidIds() {
        val image = parseMediaId("android:image:42")
        assertEquals("image", image?.kind)
        assertEquals(42L, image?.id)

        val video = parseMediaId("android:video:9223372036854775807")
        assertEquals("video", video?.kind)
        assertEquals(Long.MAX_VALUE, video?.id)
    }

    @Test
    fun parseMediaId_rejectsInvalidInput() {
        val invalid = listOf(
            "",
            "android:image:0",
            "android:image:-1",
            "android:image:abc",
            "android:image:1:2",
            "android:audio:1",
            "android:image:",
            "ios:ABC",
            "42",
            " android:image:1",
            "android:image:1 ",
            "android:image:99999999999999999999",
        )
        for (raw in invalid) {
            assertNull("expected null for '$raw'", parseMediaId(raw))
        }
    }

    @Test
    fun buildMediaId_roundtrip() {
        assertEquals("android:image:7", buildMediaId("image", 7L))
        assertEquals("android:video:7", buildMediaId("video", 7L))
        val parsed = parseMediaId(buildMediaId("video", 123456789L))
        assertEquals(ParsedMediaId("video", 123456789L), parsed)
    }

    @Test
    fun normalizeDimensions_swapsForRotatedExifOrientations() {
        assertEquals(4000 to 3000, normalizeDimensionsForOrientation(4000, 3000, 0))
        assertEquals(4000 to 3000, normalizeDimensionsForOrientation(4000, 3000, 1))
        assertEquals(4000 to 3000, normalizeDimensionsForOrientation(4000, 3000, 3))
        assertEquals(4000 to 3000, normalizeDimensionsForOrientation(4000, 3000, 180))
        for (orientation in listOf(5, 6, 7, 8, 90, 270, -90, -270)) {
            assertEquals(
                "orientation $orientation",
                3000 to 4000,
                normalizeDimensionsForOrientation(4000, 3000, orientation),
            )
        }
    }

    @Test
    fun buildQueryArgs_fetchesLimitPlusOneForHasMore() {
        val args = buildQueryArgs(limit = 30, offset = 0)
        assertEquals("DATE_ADDED DESC, _ID DESC", args.sortOrder)
        assertEquals(31, args.fetchLimit)
        assertEquals(0, args.offset)

        val paged = buildQueryArgs(limit = 30, offset = 60)
        assertEquals(31, paged.fetchLimit)
        assertEquals(60, paged.offset)

        assertEquals(2, buildQueryArgs(limit = 0, offset = -5).fetchLimit)
        assertEquals(0, buildQueryArgs(limit = 0, offset = -5).offset)
        assertEquals(101, buildQueryArgs(limit = 500, offset = 0).fetchLimit)
    }

    @Test
    fun buildLegacySortOrder_appendsLimitAndOffset() {
        val args = buildQueryArgs(limit = 30, offset = 60)
        assertEquals(
            "DATE_ADDED DESC, _ID DESC LIMIT 31 OFFSET 60",
            buildLegacySortOrder(args),
        )
    }

    @Test
    fun hasMoreFromFetched_checksProbeRow() {
        assertTrue(hasMoreFromFetched(fetched = 31, limit = 30))
        assertFalse(hasMoreFromFetched(fetched = 30, limit = 30))
        assertFalse(hasMoreFromFetched(fetched = 12, limit = 30))
        assertFalse(hasMoreFromFetched(fetched = 0, limit = 30))
    }

    @Test
    fun nextOffsetFor_returnsOffsetPlusConsumedOrNull() {
        assertEquals(30, nextOffsetFor(offset = 0, consumed = 30, hasMore = true))
        assertEquals(90, nextOffsetFor(offset = 60, consumed = 30, hasMore = true))
        assertNull(nextOffsetFor(offset = 0, consumed = 30, hasMore = false))
        assertNull(nextOffsetFor(offset = 30, consumed = 0, hasMore = false))
    }

    @Test
    fun readProjectionForKind_omitsColumnsUnavailableForImages() {
        val image = readProjectionForKind("image", withOrientation = true)
        assertTrue("_id" in image)
        assertTrue("_size" in image)
        assertTrue("orientation" in image)
        assertFalse("duration" in image)

        val imageLegacy = readProjectionForKind("image", withOrientation = false)
        assertFalse("orientation" in imageLegacy)
        assertFalse("duration" in imageLegacy)
    }

    @Test
    fun readProjectionForKind_keepsDurationForVideo() {
        val video = readProjectionForKind("video", withOrientation = true)
        assertTrue("duration" in video)
        assertTrue("orientation" in video)

        val videoLegacy = readProjectionForKind("video", withOrientation = false)
        assertTrue("duration" in videoLegacy)
        assertFalse("orientation" in videoLegacy)
    }

    @Test
    fun extensionForMedia_prefersFileNameThenMime() {
        assertEquals("mp4", extensionForMedia("video/mp4", "clip.MP4"))
        assertEquals("webm", extensionForMedia("video/webm", "clip.unknown-ext-too-long"))
        assertEquals("mov", extensionForMedia("video/quicktime", null))
        assertEquals("mkv", extensionForMedia("video/x-matroska", "video"))
        assertEquals("webm", extensionForMedia("video/webm; codecs=vp9", "clip"))
        assertEquals("mp4", extensionForMedia(null, null))
        assertEquals("mp4", extensionForMedia("video/mp4", "photo.tmp"))
        assertEquals("mp4", extensionForMedia("weird/mime!!", "no-extension"))
    }
}
