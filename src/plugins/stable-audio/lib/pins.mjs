// Every file an install downloads, pinned by size and sha256: Stability AI's own CPU build of Stable
// Audio 3 Small SFX at one revision of its ungated repository, Python's embeddable package, and the
// wheels the model's runner imports. Sizes and digests are Hugging Face's, python.org's and PyPI's
// own, read on 2026-12-15. Nothing else is fetched, and nothing is built or resolved on the computer.

/** What a pinned file is for, which decides where it goes. */
export const FileKind = {
  /** Model weights or the tokenizer: kept as they are. */
  Model: "model",
  /** Python itself, a zip. */
  Python: "python",
  /** A Python package, a wheel (a zip). */
  Wheel: "wheel",
};

/** The revision of huggingface.co/stabilityai/stable-audio-3-optimized the weights are pinned to. */
export const WEIGHTS_REVISION = "30cb2644da54bfa63275d1bc7f1fa67fc718680f";
/** The commit of github.com/Stability-AI/stable-audio-3 the vendored runner modules come from. */
export const RUNNER_COMMIT = "4007b6f2987bcb760626c2b4ae3e3541753984e9";

const WEIGHTS = `https://huggingface.co/stabilityai/stable-audio-3-optimized/resolve/${WEIGHTS_REVISION}`;
const WHEELS = "https://files.pythonhosted.org/packages";

const pin = (kind, file, url, bytes, sha256) => ({ kind, file, url, bytes, sha256 });
const model = (file, route, bytes, sha256) => pin(FileKind.Model, file, `${WEIGHTS}/${route}`, bytes, sha256);
const wheel = (folder, file, bytes, sha256) => pin(FileKind.Wheel, file, `${WHEELS}/${folder}/${file}`, bytes, sha256);

/** The model files' names, as the runner opens them. */
export const ModelFile = {
  Dit: "dit_w8a8.tflite",
  TextEncoder: "encoder_fp16.tflite",
  Decoder: "dec_w8a8.tflite",
  Tokenizer: "tokenizer.model",
};

/** The pinned files, small ones first, so a network that blocks a host is found out early. */
export const PINNED_FILES = [
  pin(
    FileKind.Python,
    "python-3.13.17-embed-amd64.zip",
    "https://www.python.org/ftp/python/3.13.17/python-3.13.17-embed-amd64.zip",
    11441267,
    "9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38",
  ),
  wheel(
    "d4/e2/32d72b0323ea360dc98e8bac38928392c4f9695554fd582dcb7ddb6066e8",
    "ai_edge_litert-2.4.1-cp313-cp313-win_amd64.whl",
    18604359,
    "09d047e1e7ee249cc4a02186284868f8945e6c78f5b9ffe90f029e593ab63d21",
  ),
  wheel(
    "45/74/bb9161943fb65caf24e4bb04c788f5c7815e6cb78ac595e7f46781033c82",
    "numpy-2.5.5-cp313-cp313-win_amd64.whl",
    12573354,
    "e0608d1585557b68dcb6a70a41654f7536567960afad79d91752d2863b242b68",
  ),
  wheel(
    "a3/39/41b3c56beb8ced46bfb346a638ca588741fcd10b6e1143d9143787e1c66d",
    "sentencepiece-0.2.3-cp313-cp313-win_amd64.whl",
    1655543,
    "84e9def430ca8cc848b84adb304ffb77bff151cfc7dc66eb881f0385258f536b",
  ),
  wheel(
    "ed/97/b39c18ac1df45e755ca22b8b00e872929da5d107998a207a5e4ac831bfda",
    "soundfile-0.14.0-py2.py3-none-win_amd64.whl",
    1021480,
    "299491d3499460fb1b74bb4bd78b57ffc2d243a5fafa7b6ec1b264875c78453e",
  ),
  wheel(
    "60/a6/8b149b2c3f2e11aaa1618ef64500b45f50f22c57a977a4dff1aff1f91042",
    "cffi-2.1.1-cp313-cp313-win_amd64.whl",
    185688,
    "1aa5645c30469b09530c4ebca77ebf8f17618293c58f8549cb1a543a50236e7d",
  ),
  wheel(
    "b6/ae/315bbeee126a769cbde43cf4908acb4b40408d8bf8bbf334dd7368d8dadf",
    "pycparser-3.12-py3-none-any.whl",
    62600,
    "a076f3f489b39b43ed13563a1dafe42447445bec2e294154ec5c57fcdda4c85e",
  ),
  wheel(
    "e1/8b/200088c6859d8221454825959df35b5244fa9bdf263fd0249ac5fb75e281",
    "ml_dtypes-0.5.4-cp313-cp313-win_amd64.whl",
    212224,
    "f21c9219ef48ca5ee78402d5cc831bd58ea27ce89beda894428bc67a52da5328",
  ),
  wheel(
    "e6/7f/bcc7654037a71c703a330be75a85a76b0b548c8d0edbfe092a662d268724",
    "flatbuffers-26.12.11-py3-none-any.whl",
    30962,
    "d66fbef33012bcb895eed8254f91ced8c3d5ef4ed6019ae3fe96195edd53e6b3",
  ),
  wheel(
    "2d/4f/8f5e5c666de369b3eb8d4db6419425c7bbc7dd1ff8cddad21b0030960772",
    "protobuf-7.37.0-cp310-abi3-win_amd64.whl",
    473735,
    "ede61b5c93df06bbb412067ea5b07cd150e1eddafe368a4434186947a4ae4522",
  ),
  wheel(
    "a7/03/921a3d3c75785aca9ebfbfcabfbc3a1be12e2ab5265deb026d55a5a3f83e",
    "tqdm-4.70.1-py3-none-any.whl",
    80199,
    "c293e525e6fef9c20e8728fd4612df02a0aa31bb5fe91ecd93e123b1b7bffa73",
  ),
  wheel(
    "49/d3/b8441a820a491ddfc024b0b0cf0393375b75ea13866d9c66727e54c2fc80",
    "typing_extensions-4.16.0-py3-none-any.whl",
    45571,
    "481caa481374e813c1b176ada14e97f1f67a4539ce9cfeb3f350d78d6370c2e8",
  ),
  model(
    ModelFile.Tokenizer,
    "tokenizer.model",
    4241003,
    "61a7b147390c64585d6c3543dd6fc636906c9af3865a5548f27f31aee1d4c8e2",
  ),
  model(
    ModelFile.Decoder,
    "tflite/same-s/dec_w8a8.tflite",
    94092016,
    "2fc31cdc42a54342233fb8c6da636565b1191d97002665e21812e981490434a6",
  ),
  model(
    ModelFile.Dit,
    "tflite/sa3-sm-sfx/dit_w8a8.tflite",
    539350360,
    "d3f99409f446eff9a625768ba2ee09a2347ea90c4897c1662fbcd8837fae3045",
  ),
  model(
    ModelFile.TextEncoder,
    "tflite/t5gemma/encoder_fp16.tflite",
    563818608,
    "8530d0b3e6b9b9dcf1239145c2a853fb749708eaddbb472ff8f0802b50059372",
  ),
];
