import {
  DATA_KWSPARSE_GZ_B64,
  SparseBase,
  decodeKwsparse,
  gunzipIfNeeded,
} from "virtual:d7-cloud-vm-guest";

import { base64ToBytes } from "./base64.ts";
import type { DataDiskTemplate } from "./data-disk-template.ts";

/** Only what is written to a disk takes space. One that is smaller grows to this when it is opened. */
export const DATA_DISK_SIZE_BYTES = 32 * 1024 ** 3;

/**
 * The blank file system that disks were made from while they had 128 MiB. Blocks that such a disk has not
 * stored yet are still read from it, so those disks must never see another template.
 */
const FIRST_TEMPLATE_KWSPARSE_GZ_B64 =
  "H4sIAAAAAAACE+3dQWvTYBzH8d+TqsuyabZ1Oneru4lQ6CgT0UHnSedFLOLVwVBYxU5b8bjuDXjy4NUXIPgShiff" +
  "hDdhXqTg3E2oJPm3tl08OaRpvx9I/0n6kPA8Tf88T/rQ3HtUvb/xoFqS5CsyJ83qD2dx3uKCxbzFRYsXLV6yuGTx" +
  "isVSN/oCMOlatkg6fCod7yXrni29963Mznq5JnU61baLc1KyPZijZmzjlqRPnhQVaN65+/V2Y/Pt+/rr9vSvxfLL" +
  "2vZWc+u0KxOe2NOf5hrF62vtYPPLx903D1/8uPrZuUovx0b1CI5yOtNXPrD8GdiRVyQtR+0USqvp+dP1bxRUGNxh" +
  "onN8eDxel1H+Ml8lAACALJi3ewOluP9/vOfRJAAAAAAAjJ0OMNkcWQAAAADAJIh+75+V84q9dc8rFpM5vN/CwHtW" +
  "bzSvPam/er5NWwEAAAAAkFUzQ+P/n2Ey/gcAAAAAAGNmjiYAAAAAAIDxPwAAAAAAYPwPAAAAAABG2cHNG+/skdR2" +
  "IyC+GeCGn2XdNfwc77+VAwAAAAAAo6MzRRsAAAAAADApdtbLte4ySfX+vpFMeThZ/5z8OCavwZHrTpKIRZMeFk7h" +
  "/IWUz4GrEcD/0NqPJoFVUvKfU+sfj13yB7fdCOa/uP6SS6t/0gDd/J8byP+BpCWLoaQVScuSDkNp1Sf/IxsOov5P" +
  "Ja3/49m1md7/idbz9H8AINO8eLSb5PSzks5JmrLMP219nOQ5gdJ5SResz8PfBgAAAAAAkA2/AWVhZpR4wAAA";

const TEMPLATES: Record<DataDiskTemplate, string> = {
  "128MiB": FIRST_TEMPLATE_KWSPARSE_GZ_B64,
  "32GiB": DATA_KWSPARSE_GZ_B64,
};

export async function openDataDiskTemplate(template: DataDiskTemplate): Promise<unknown> {
  const packed = await gunzipIfNeeded(base64ToBytes(TEMPLATES[template]));
  return SparseBase.fromKwsparse(decodeKwsparse(packed));
}
