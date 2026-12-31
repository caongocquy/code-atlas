use ort::{
    session::{Session, builder::GraphOptimizationLevel},
    value::Tensor,
};
use serde_json::{Value, json};
use std::{
    env,
    io::{self, BufRead, Read, Write},
    path::PathBuf,
};
use tokenizers::Tokenizer;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

struct Inputs {
    rows: usize,
    cols: usize,
    ids: Vec<i64>,
    mask: Vec<i64>,
    types: Vec<i64>,
}
fn tokenize(tok: &Tokenizer, texts: &[String]) -> Result<Inputs> {
    if texts.is_empty() {
        return Err("empty batch".into());
    }
    // Transformers.js applies special tokens first, then slices to model_max_length,
    // even when that clips the final SEP. Mirror this instead of tokenizers'
    // default truncation, which preserves SEP by reserving its slot.
    let enc = tok.encode_batch(texts.to_vec(), true)?;
    let rows = enc.len();
    let cols = enc
        .iter()
        .map(|e| e.len().min(512))
        .max()
        .ok_or("empty encoding")?;
    if cols == 0 {
        return Err("unexpected tokenizer shape".into());
    }
    let mut ids = Vec::with_capacity(rows * cols);
    let mut mask = Vec::with_capacity(rows * cols);
    let mut types = Vec::with_capacity(rows * cols);
    for e in &enc {
        let len = e.len().min(cols);
        ids.extend(e.get_ids()[..len].iter().map(|x| *x as i64));
        mask.extend(e.get_attention_mask()[..len].iter().map(|x| *x as i64));
        types.extend(e.get_type_ids()[..len].iter().map(|x| *x as i64));
        ids.extend(std::iter::repeat_n(0, cols - len));
        mask.extend(std::iter::repeat_n(0, cols - len));
        types.extend(std::iter::repeat_n(0, cols - len));
    }
    Ok(Inputs {
        rows,
        cols,
        ids,
        mask,
        types,
    })
}
fn embed(tok: &Tokenizer, session: &mut Session, texts: &[String]) -> Result<Vec<Vec<f32>>> {
    let input = tokenize(tok, texts)?;
    let shape = [input.rows, input.cols];
    let outputs = session.run(ort::inputs![
        "input_ids"=>Tensor::from_array((shape,input.ids))?,
        "attention_mask"=>Tensor::from_array((shape,input.mask.clone()))?,
        "token_type_ids"=>Tensor::from_array((shape,input.types))?,
    ])?;
    let (shape_out, raw) = outputs["last_hidden_state"].try_extract_tensor::<f32>()?;
    if shape_out.as_ref() != [input.rows as i64, input.cols as i64, 384] {
        return Err(format!("bad output shape: {shape_out:?}").into());
    }
    let mut vectors = Vec::with_capacity(input.rows);
    for row in 0..input.rows {
        let mask = &input.mask[row * input.cols..(row + 1) * input.cols];
        let embeddings = &raw[row * input.cols * 384..(row + 1) * input.cols * 384];
        let mut sum = [0f64; 384];
        let mut count = 0f64;
        for (attn, values) in mask.iter().zip(embeddings.chunks_exact(384)) {
            if *attn != 0 {
                count += *attn as f64;
                for (total, value) in sum.iter_mut().zip(values) {
                    *total += (*value as f64) * (*attn as f64);
                }
            }
        }
        if count == 0.0 {
            return Err("zero unmasked tokens".into());
        }
        let mut pooled = sum.iter().map(|x| (*x / count) as f32).collect::<Vec<_>>();
        let norm = pooled
            .iter()
            .map(|x| (*x as f64).powi(2))
            .sum::<f64>()
            .sqrt();
        if !norm.is_finite() || norm == 0.0 {
            return Err("invalid vector norm".into());
        }
        for v in &mut pooled {
            *v = (*v as f64 / norm) as f32;
        }
        vectors.push(pooled);
    }
    Ok(vectors)
}
const MAX_FRAME_BYTES: usize = 1024 * 1024;
const MAX_BATCH: usize = 32;

fn main() -> Result<()> {
    let args: Vec<String> = env::args().collect();
    if !(4..=5).contains(&args.len()) || args[1] != "--worker-v1" {
        return Err("usage: codeatlas-native-embedding-worker --worker-v1 <absolute ORT library> <absolute pinned model directory> [fp32|q8]".into());
    }
    let precision = args.get(4).map(String::as_str).unwrap_or("fp32");
    let model_file = match precision {
        "fp32" => "onnx/model.onnx",
        "q8" => "onnx/model_quantized.onnx",
        _ => return Err("unsupported precision".into()),
    };
    let library = PathBuf::from(&args[2]);
    let model_dir = PathBuf::from(&args[3]);
    if !library.is_absolute() || !model_dir.is_absolute() || ort::MINOR_VERSION != 30 {
        return Err("worker requires absolute asset paths and ORT API 30".into());
    }
    let env = ort::init_from(library)?.build()?;
    let mut session = Session::builder(&env)?
        .with_optimization_level(GraphOptimizationLevel::All)
        .map_err(|e| e.to_string())?
        .commit_from_file(model_dir.join(model_file))?;
    let mut tok = Tokenizer::from_file(model_dir.join("tokenizer.json"))?;
    tok.with_truncation(None)?;
    tok.with_padding(None);

    let stdin = io::stdin();
    let mut input = stdin.lock();
    let stdout = io::stdout();
    let mut output = stdout.lock();
    let mut expected_id = 1_u64;
    let mut initialized = false;
    // Worker reads bounded newline-delimited JSON; invalid frames end the process.
    loop {
        let mut frame = Vec::new();
        let count = (&mut input)
            .take(MAX_FRAME_BYTES as u64)
            .read_until(b'\n', &mut frame)?;
        if count == 0 {
            break;
        }
        if frame.last() != Some(&b'\n') {
            return Err("oversized or incomplete request frame".into());
        }
        let request: Value = serde_json::from_slice(&frame)?;
        if request["id"].as_u64() != Some(expected_id) || request["protocol"].as_u64() != Some(1) {
            return Err("invalid protocol/request ID".into());
        }
        let response = match request["op"].as_str() {
            Some("hello") if !initialized => {
                initialized = true;
                json!({"protocol":1,"id":expected_id,"model":"Xenova/all-MiniLM-L6-v2",
                    "revision":"751bff37182d3f1213fa05d7196b954e230abad9","precision":precision,
                    "dimensions":384,"batchSize":MAX_BATCH,"runtimeApi":30,
                    "tokenizer":"minilm-js-post-special-truncation-v1"})
            }
            Some("embed") if initialized => {
                let texts: Vec<String> = serde_json::from_value(request["texts"].clone())?;
                if texts.is_empty() || texts.len() > MAX_BATCH {
                    return Err("invalid batch size".into());
                }
                let vectors = embed(&tok, &mut session, &texts)?;
                json!({"protocol":1,"id":expected_id,"vectors":vectors})
            }
            _ => return Err("invalid operation".into()),
        };
        let mut bytes = serde_json::to_vec(&response)?;
        bytes.push(b'\n');
        if bytes.len() > MAX_FRAME_BYTES {
            return Err("response frame too large".into());
        }
        output.write_all(&bytes)?;
        output.flush()?;
        expected_id = expected_id.checked_add(1).ok_or("request ID overflow")?;
    }
    Ok(())
}
