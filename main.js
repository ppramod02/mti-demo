const sdk = require("microsoft-cognitiveservices-speech-sdk");
const fs = require("fs");
const _ = require("lodash");
const difflib = require("difflib");
const axios = require("axios");
const dotenv = require("dotenv");
const { execSync } = require("child_process");
const path = require("path");
const os = require("os");


dotenv.config();

// MTI calculation -> 40% Accuracy (individual sound correctness) + 30% Fluency (rhythm and pace) + 30% Prosody (intonation and stress patterns)
const pronunciationAssessmentContinuousWithFile = () => {
  // === CONFIGURATION ===
  // Read WAV as Buffer and validate RIFF/WAVE header before passing to SDK
  const wavPath = "audio-samples/one.pcm16.wav";
  const wavBuffer = fs.readFileSync(wavPath);
  const riff = wavBuffer.subarray(0, 4).toString("ascii");
  const wave = wavBuffer.subarray(8, 12).toString("ascii");
  console.log(riff, wave);
  if (riff !== "RIFF" || wave !== "WAVE") {
    console.error(
      `Invalid WAV file header for ${wavPath}. Expected RIFF/WAVE but found '${riff}/${wave}'.\n` +
      "Please convert the file to PCM 16-bit mono 16kHz WAV (RIFF). Example with ffmpeg:\n" +
      "ffmpeg -y -i audio-samples/one.wav -ac 1 -ar 16000 -sample_fmt s16 audio-samples/one.pcm16.wav"
    );
    return;
  }
  const audioConfig = sdk.AudioConfig.fromWavFileInput(wavBuffer);
  const speechConfig = sdk.SpeechConfig.fromSubscription(process.env.AZURE_SUB_KEY, process.env.AZURE_REGION);

  const reference_text = "the library was filled with rows of books but few people were there";
  const language = "en-IN"; // or "en-IN" for Indian speakers

  speechConfig.speechRecognitionLanguage = language;

  // === PRONUNCIATION CONFIG ===
  const pronunciationAssessmentConfig = new sdk.PronunciationAssessmentConfig(
    reference_text,
    sdk.PronunciationAssessmentGradingSystem.HundredMark,
    sdk.PronunciationAssessmentGranularity.Phoneme,
    true
  );
  pronunciationAssessmentConfig.enableProsodyAssessment = true;

  const reco = new sdk.SpeechRecognizer(speechConfig, audioConfig);
  pronunciationAssessmentConfig.applyTo(reco);

  // === SCORE TRACKERS ===
  const scoreNumber = {
    accuracyScore: 0,
    fluencyScore: 0,
    compScore: 0,
    prosodyScore: 0,
    pronScore: 0,
  };
  console.log(scoreNumber);

  const allWords = [];
  const recognizedWords = [];
  const currentText = [];
  const fluencyScores = [];
  const prosodyScores = [];
  const durations = [];
  let startOffset = 0;
  let jo = {};

  // === EVENT HANDLERS ===
  // === DIAGNOSTIC LOGGING ===
  reco.sessionStarted = () => {
    console.log("[sessionStarted]");
  };

  reco.speechStartDetected = () => {
    console.log("[speechStartDetected]");
  };

  reco.speechEndDetected = () => {
    console.log("[speechEndDetected]");
  };

  reco.recognizing = (s, e) => {
    console.log("(recognizing):", e.result.text);
  };

  let processed = false;
  reco.recognized = (s, e) => {
    if (processed) return;
    if (!e.result || !e.result.text) return;

    console.log("Recognized text:", e.result.text);
    const pronunciation_result = sdk.PronunciationAssessmentResult.fromResult(e.result);
    console.log(`Accuracy: ${pronunciation_result.accuracyScore}, Fluency: ${pronunciation_result.fluencyScore}, Completeness: ${pronunciation_result.completenessScore}, Prosody: ${pronunciation_result.prosodyScore}`);

    jo = JSON.parse(e.result.properties.getProperty(sdk.PropertyId.SpeechServiceResponse_JsonResult));
    const nb = jo["NBest"][0];
    startOffset = nb.Words[0].Offset;
    const localtext = _.map(nb.Words, (item) => item.Word.toLowerCase());
    currentText.push(...localtext);

    fluencyScores.push(nb.PronunciationAssessment.FluencyScore);
    prosodyScores.push(nb.PronunciationAssessment.ProsodyScore);

    const isSucceeded = jo.RecognitionStatus === "Success";
    const nBestWords = nb.Words;

    const durationList = [];
    _.forEach(nBestWords, (word) => {
      recognizedWords.push(word);
      durationList.push(word.Duration);
    });
    durations.push(_.sum(durationList));

    if (isSucceeded && nBestWords) {
      allWords.push(...nBestWords);
    }

    processed = true;
  };

  // === CALCULATE OVERALL SCORES ===
  function calculateOverallPronunciationScore() {
    const resText = currentText.join(" ").toLowerCase().replace(/[^\w\s']/g, "");
    const wholelyrics = reference_text.toLowerCase().replace(/[^\w\s']/g, "");

    const wholelyricsArry = wholelyrics.split(" ").filter(Boolean);
    const resTextArray = resText.split(" ").filter(Boolean);

    const diff = new difflib.SequenceMatcher(null, wholelyricsArry, resTextArray);
    const lastWords = [];

    for (const d of diff.getOpcodes()) {
      if (d[0] === "insert" || d[0] === "replace") {
        for (let j = d[3]; j < d[4]; j++) {
          if (allWords[j]) {
            allWords[j].PronunciationAssessment.ErrorType = "Insertion";
            lastWords.push(allWords[j]);
          }
        }
      }
      if (d[0] === "delete" || d[0] === "replace") {
        for (let i = d[1]; i < d[2]; i++) {
          lastWords.push({
            Word: wholelyricsArry[i],
            PronunciationAssessment: { ErrorType: "Omission" },
          });
        }
      }
      if (d[0] === "equal") {
        for (let k = d[3]; k < d[4]; k++) {
          lastWords.push(allWords[k]);
        }
      }
    }

    // COMPLETENESS SCORE
    const recognizedWordsRes = recognizedWords.filter(
      (w) => w.PronunciationAssessment.ErrorType === "None"
    );
    let compScore = Math.min(100, Math.round((recognizedWordsRes.length / wholelyricsArry.length) * 100));
    scoreNumber.compScore = compScore;

    // ACCURACY SCORE
    const accuracyScores = lastWords
      .filter((w) => w.PronunciationAssessment.ErrorType !== "Insertion")
      .map((w) => Number(w?.PronunciationAssessment?.AccuracyScore ?? 0));

    scoreNumber.accuracyScore = Math.round(_.sum(accuracyScores) / accuracyScores.length);

    // FLUENCY SCORE
    if (startOffset) {
      const weighted = fluencyScores.map((x, i) => x * durations[i]);
      scoreNumber.fluencyScore = _.sum(weighted) / _.sum(durations);
    }

    // PROSODY SCORE
    scoreNumber.prosodyScore = Math.round(_.sum(prosodyScores) / prosodyScores.length);

    // OVERALL PRONUNCIATION SCORE
    scoreNumber.pronScore = Math.round(
      scoreNumber.accuracyScore * 0.4 +
      scoreNumber.fluencyScore * 0.3 +
      scoreNumber.prosodyScore * 0.3
    );

    // === MTI INDEX ===
    const MTI_Index = 100 - (
      (scoreNumber.accuracyScore * 0.4) +
      (scoreNumber.fluencyScore * 0.3) +
      (scoreNumber.prosodyScore * 0.3)
    );

    console.log("\n=== Pronunciation Assessment Summary ===");
    console.log("Accuracy:", scoreNumber.accuracyScore);
    console.log("Fluency:", scoreNumber.fluencyScore);
    console.log("Completeness:", scoreNumber.compScore);
    console.log("Prosody:", scoreNumber.prosodyScore);
    console.log("Overall Pronunciation Score:", scoreNumber.pronScore);
    console.log("Mother Tongue Influence Index:", MTI_Index.toFixed(1), "(Lower = Better)");

    console.log("\nWord-wise details:");
    lastWords.forEach((w, i) => {
      console.log(
        `${i + 1}. ${w.Word} | Accuracy: ${w.PronunciationAssessment.AccuracyScore ?? "NA"} | Error: ${w.PronunciationAssessment.ErrorType}`
      );
    });
  }

  reco.canceled = (s, e) => {
    if (e.reason === sdk.CancellationReason.Error) {
      console.error("Error:", e.errorDetails);
    }
    reco.stopContinuousRecognitionAsync();
    reco.close();
    clearTimeout(stopTimer);
  };

  // Start single-shot recognition to avoid hanging
  console.log("Starting recognition from file: audio-samples/one.wav");
  reco.recognizeOnceAsync(
    (result) => {
      if (result) {
        // Manually invoke recognized handler logic
        reco.recognized(reco, { result });
      }
      calculateOverallPronunciationScore();
      reco.close();
    },
    (err) => {
      console.error("recognizeOnceAsync error:", err);
      reco.close();
    }
  );
};

pronunciationAssessmentContinuousWithFile();



// ====================================================================================================================











const pronunciationAssessmentContinuousWithSignedUrl = async (signedUrl) => {
  let tempInputFile = null;
  let tempWavFile = null;

  try {
    // Download audio
    const response = await axios.get(signedUrl, { responseType: "arraybuffer" });
    const audioBuffer = Buffer.from(response.data);
    const head = audioBuffer.subarray(0, 64);
    const headAscii = head.toString("ascii").replace(/[^\x20-\x7E]/g, ".");

    // Detect format
    const riff = audioBuffer.subarray(0, 4).toString("ascii");
    const wave = audioBuffer.subarray(8, 12).toString("ascii");
    const isRiffWav = riff === "RIFF" && wave === "WAVE";
    const isOgg = headAscii.startsWith("OggS");
    const isId3Mp3 = headAscii.startsWith("ID3");
    const isMpegMp3 = head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
    const isWebm = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;

    let detected = "unknown";
    let ext = ".dat";
    if (isRiffWav) {
      detected = "wav";
      ext = ".wav";
    } else if (isWebm) {
      detected = "webm";
      ext = ".webm";
    } else if (isOgg) {
      detected = "ogg";
      ext = ".ogg";
    } else if (isId3Mp3 || isMpegMp3) {
      detected = "mp3";
      ext = ".mp3";
    }

    // Convert to PCM WAV if needed
    let wavBuffer;

    if (isRiffWav) {
      wavBuffer = audioBuffer;
    } else {
      tempInputFile = path.join(os.tmpdir(), `azure-input-${Date.now()}${ext}`);
      tempWavFile = path.join(os.tmpdir(), `azure-output-${Date.now()}.wav`);

      fs.writeFileSync(tempInputFile, audioBuffer);

      try {
        execSync(
          `ffmpeg -y -i "${tempInputFile}" -ac 1 -ar 16000 -sample_fmt s16 "${tempWavFile}"`,
          { stdio: 'ignore' }
        );
        wavBuffer = fs.readFileSync(tempWavFile);
      } catch (ffmpegError) {
        throw new Error("FFmpeg conversion failed. Please ensure ffmpeg is installed.");
      }
    }

    // Verify WAV header
    const riffCheck = wavBuffer.subarray(0, 4).toString("ascii");
    const waveCheck = wavBuffer.subarray(8, 12).toString("ascii");
    if (riffCheck !== "RIFF" || waveCheck !== "WAVE") {
      throw new Error(`Invalid WAV format after conversion`);
    }

    // Azure Speech SDK setup
    const audioConfig = sdk.AudioConfig.fromWavFileInput(wavBuffer);
    const speechConfig = sdk.SpeechConfig.fromSubscription(
      process.env.AZURE_SUB_KEY,
      process.env.AZURE_REGION
    );

    const reference_text = "that guy's driving license is valid until 31st december 2025 and issued by UK government";
    const language = "en-US";

    speechConfig.speechRecognitionLanguage = language;

    // Pronunciation config
    const pronunciationAssessmentConfig = new sdk.PronunciationAssessmentConfig(
      reference_text,
      sdk.PronunciationAssessmentGradingSystem.HundredMark,
      sdk.PronunciationAssessmentGranularity.Phoneme,
      true
    );
    pronunciationAssessmentConfig.enableProsodyAssessment = true;

    const reco = new sdk.SpeechRecognizer(speechConfig, audioConfig);
    pronunciationAssessmentConfig.applyTo(reco);

    // Score trackers
    const scoreNumber = {
      accuracyScore: 0,
      fluencyScore: 0,
      compScore: 0,
      prosodyScore: 0,
      pronScore: 0,
    };

    const allWords = [];
    const recognizedWords = [];
    const currentText = [];
    const fluencyScores = [];
    const prosodyScores = [];
    const durations = [];
    let startOffset = 0;

    // Calculate overall scores
    function calculateOverallPronunciationScore() {
      if (allWords.length === 0) {
        console.error("No words recognized - speech detection failed");
        return;
      }

      const resText = currentText.join(" ").toLowerCase().replace(/[^\w\s']/g, "");
      const wholelyrics = reference_text.toLowerCase().replace(/[^\w\s']/g, "");

      const wholelyricsArry = wholelyrics.split(" ").filter(Boolean);
      const resTextArray = resText.split(" ").filter(Boolean);

      const diff = new difflib.SequenceMatcher(null, wholelyricsArry, resTextArray);
      const lastWords = [];

      for (const d of diff.getOpcodes()) {
        if (d[0] === "insert" || d[0] === "replace") {
          for (let j = d[3]; j < d[4]; j++) {
            if (allWords[j]) {
              allWords[j].PronunciationAssessment.ErrorType = "Insertion";
              lastWords.push(allWords[j]);
            }
          }
        }
        if (d[0] === "delete" || d[0] === "replace") {
          for (let i = d[1]; i < d[2]; i++) {
            lastWords.push({
              Word: wholelyricsArry[i],
              PronunciationAssessment: { ErrorType: "Omission" },
            });
          }
        }
        if (d[0] === "equal") {
          for (let k = d[3]; k < d[4]; k++) {
            lastWords.push(allWords[k]);
          }
        }
      }

      // Completeness score
      const recognizedWordsRes = recognizedWords.filter(
        (w) => w.PronunciationAssessment.ErrorType === "None"
      );
      let compScore = Math.min(100, Math.round((recognizedWordsRes.length / wholelyricsArry.length) * 100));
      scoreNumber.compScore = compScore;

      // Accuracy score
      const accuracyScores = lastWords
        .filter((w) => w.PronunciationAssessment.ErrorType !== "Insertion")
        .map((w) => Number(w?.PronunciationAssessment?.AccuracyScore ?? 0));

      scoreNumber.accuracyScore = accuracyScores.length > 0
        ? Math.round(_.sum(accuracyScores) / accuracyScores.length)
        : 0;

      // Fluency score
      if (startOffset && durations.length > 0) {
        const weighted = fluencyScores.map((x, i) => x * durations[i]);
        scoreNumber.fluencyScore = Math.round(_.sum(weighted) / _.sum(durations));
      }

      // Prosody score
      scoreNumber.prosodyScore = prosodyScores.length > 0
        ? Math.round(_.sum(prosodyScores) / prosodyScores.length)
        : 0;

      // Overall pronunciation score
      scoreNumber.pronScore = Math.round(
        scoreNumber.accuracyScore * 0.4 +
        scoreNumber.fluencyScore * 0.3 +
        scoreNumber.prosodyScore * 0.3
      );

      // MTI Index
      const MTI_Index = 100 - (
        (scoreNumber.accuracyScore * 0.4) +
        (scoreNumber.fluencyScore * 0.3) +
        (scoreNumber.prosodyScore * 0.3)
      );

      // Log results using lodash
      const results = {
        scores: {
          accuracy: scoreNumber.accuracyScore,
          fluency: scoreNumber.fluencyScore,
          completeness: scoreNumber.compScore,
          prosody: scoreNumber.prosodyScore,
          overall: scoreNumber.pronScore,
        },
        mtiIndex: _.round(MTI_Index, 1),
        wordDetails: _.map(lastWords, (w, i) => ({
          position: i + 1,
          word: w.Word,
          accuracy: w.PronunciationAssessment.AccuracyScore ?? "NA",
          error: w.PronunciationAssessment.ErrorType,
        })),
        summary: {
          totalWords: lastWords.length,
          correctWords: _.filter(lastWords, w => w.PronunciationAssessment.ErrorType === "None").length,
          omissions: _.filter(lastWords, w => w.PronunciationAssessment.ErrorType === "Omission").length,
          insertions: _.filter(lastWords, w => w.PronunciationAssessment.ErrorType === "Insertion").length,
        }
      };

      console.log("\n" + "=".repeat(50));
      console.log("PRONUNCIATION ASSESSMENT RESULTS");
      console.log("=".repeat(50));
      console.log("\nScores:");
      _.forEach(results.scores, (value, key) => {
        console.log(`  ${_.capitalize(key)}: ${value}`);
      });
      console.log(`\nMother Tongue Influence Index: ${results.mtiIndex} (Lower = Better)`);
      console.log("\nSummary:");
      _.forEach(results.summary, (value, key) => {
        console.log(`  ${_.startCase(key)}: ${value}`);
      });
      console.log("\nWord Details:");
      _.forEach(results.wordDetails, w => {
        console.log(`  ${w.position}. ${w.word} | Accuracy: ${w.accuracy} | Error: ${w.error}`);
      });
      console.log("=".repeat(50) + "\n");

      return results;
    }

    // Event handlers
    reco.recognized = (s, e) => {
      if (!e.result || !e.result.text || e.result.text === "." || e.result.reason === sdk.ResultReason.NoMatch) {
        return;
      }

      const jo = JSON.parse(e.result.properties.getProperty(sdk.PropertyId.SpeechServiceResponse_JsonResult));

      if (!jo.NBest || jo.NBest.length === 0) {
        return;
      }

      const nb = jo["NBest"][0];

      if (!nb.Words || nb.Words.length === 0) {
        return;
      }

      // Filter out words with Omission error
      const spokenWords = nb.Words.filter(w => w.PronunciationAssessment.ErrorType !== "Omission");

      if (spokenWords.length === 0) {
        return;
      }

      startOffset = spokenWords[0].Offset;
      const localtext = _.map(spokenWords, (item) => item.Word.toLowerCase());
      currentText.push(...localtext);

      fluencyScores.push(nb.PronunciationAssessment.FluencyScore);
      prosodyScores.push(nb.PronunciationAssessment.ProsodyScore);

      const durationList = [];
      _.forEach(spokenWords, (word) => {
        recognizedWords.push(word);
        durationList.push(word.Duration);
      });
      durations.push(_.sum(durationList));

      allWords.push(...spokenWords);
    };

    reco.canceled = (s, e) => {
      if (e.reason === sdk.CancellationReason.Error) {
        console.error("Azure Speech SDK Error:", e.errorDetails);
      }
      reco.close();
    };

    // Start recognition
    return new Promise((resolve, reject) => {
      reco.recognizeOnceAsync(
        (result) => {
          setTimeout(() => {
            const results = calculateOverallPronunciationScore();
            reco.close();
            resolve(results || scoreNumber);
          }, 100);
        },
        (err) => {
          console.error("Recognition error:", err);
          reco.close();
          reject(err);
        }
      );
    });

  } finally {
    // Clean up temp files
    if (tempInputFile && fs.existsSync(tempInputFile)) {
      try {
        fs.unlinkSync(tempInputFile);
      } catch (e) {
        // Silent cleanup
      }
    }
    if (tempWavFile && fs.existsSync(tempWavFile)) {
      try {
        fs.unlinkSync(tempWavFile);
      } catch (e) {
        // Silent cleanup
      }
    }
  }
};

// Example usage
// pronunciationAssessmentContinuousWithSignedUrl("https://pehchaan-audio-answer-upload-dev.s3.ap-south-1.amazonaws.com/user_9194_attempt_36058_interview_question_767.wav?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Credential=AKIAT7V3L5T3FQOQE3VF%2F20251021%2Fap-south-1%2Fs3%2Faws4_request&X-Amz-Date=20251021T063635Z&X-Amz-Expires=3600&X-Amz-Signature=880bf9d598b5f1f91ea8f2e4a967ebbce7338fa28794255928691e6d9470604e&X-Amz-SignedHeaders=host&x-id=GetObject")
//   .then((scores) => console.log("\nFinal scores:", scores))
//   .catch((err) => console.error("Error:", err));

const contentAndPronunciationAssessmentWithSignedUrl = async (signedUrl, referenceText, language = "en-US", topic = "Talk about your day today") => {
  let tempInputFile = null;
  let tempWavFile = null;

  try {
    // Download audio using the same method as the existing function
    const response = await axios.get(signedUrl, { responseType: "arraybuffer" });
    const audioBuffer = Buffer.from(response.data);
    const head = audioBuffer.subarray(0, 64);
    const headAscii = head.toString("ascii").replace(/[^\x20-\x7E]/g, ".");

    // Detect format using the same logic
    const riff = audioBuffer.subarray(0, 4).toString("ascii");
    const wave = audioBuffer.subarray(8, 12).toString("ascii");
    const isRiffWav = riff === "RIFF" && wave === "WAVE";
    const isOgg = headAscii.startsWith("OggS");
    const isId3Mp3 = headAscii.startsWith("ID3");
    const isMpegMp3 = head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
    const isWebm = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;

    let detected = "unknown";
    let ext = ".dat";
    if (isRiffWav) {
      detected = "wav";
      ext = ".wav";
    } else if (isWebm) {
      detected = "webm";
      ext = ".webm";
    } else if (isOgg) {
      detected = "ogg";
      ext = ".ogg";
    } else if (isId3Mp3 || isMpegMp3) {
      detected = "mp3";
      ext = ".mp3";
    }

    // Convert to PCM WAV if needed using the same conversion logic
    let wavBuffer;

    if (isRiffWav) {
      wavBuffer = audioBuffer;
    } else {
      tempInputFile = path.join(os.tmpdir(), `azure-input-${Date.now()}${ext}`);
      tempWavFile = path.join(os.tmpdir(), `azure-output-${Date.now()}.wav`);

      fs.writeFileSync(tempInputFile, audioBuffer);

      try {
        execSync(
          `ffmpeg -y -i "${tempInputFile}" -ac 1 -ar 16000 -sample_fmt s16 "${tempWavFile}"`,
          { stdio: 'ignore' }
        );
        wavBuffer = fs.readFileSync(tempWavFile);
      } catch (ffmpegError) {
        throw new Error("FFmpeg conversion failed. Please ensure ffmpeg is installed.");
      }
    }

    // Verify WAV header
    const riffCheck = wavBuffer.subarray(0, 4).toString("ascii");
    const waveCheck = wavBuffer.subarray(8, 12).toString("ascii");
    if (riffCheck !== "RIFF" || waveCheck !== "WAVE") {
      throw new Error(`Invalid WAV format after conversion`);
    }

    // Azure Speech SDK setup
    const audioConfig = sdk.AudioConfig.fromWavFileInput(wavBuffer);
    const speechConfig = sdk.SpeechConfig.fromSubscription(
      process.env.AZURE_SUB_KEY,
      process.env.AZURE_REGION
    );

    speechConfig.speechRecognitionLanguage = language;

    // Pronunciation config with content assessment
    const pronunciationAssessmentConfig = new sdk.PronunciationAssessmentConfig(
      referenceText,
      sdk.PronunciationAssessmentGradingSystem.HundredMark,
      sdk.PronunciationAssessmentGranularity.Phoneme,
      true
    );

    // Enable prosody assessment for pronunciation
    pronunciationAssessmentConfig.enableProsodyAssessment = true;

    // Enable content assessment with topic
    pronunciationAssessmentConfig.enableContentAssessment = true;
    pronunciationAssessmentConfig.topic = topic;

    const reco = new sdk.SpeechRecognizer(speechConfig, audioConfig);
    pronunciationAssessmentConfig.applyTo(reco);

    // Score trackers for pronunciation
    const pronunciationScores = {
      accuracyScore: 0,
      fluencyScore: 0,
      compScore: 0,
      prosodyScore: 0,
      pronScore: 0,
    };

    // Score trackers for content assessment (Azure built-in)
    const contentScores = {
      vocabularyScore: 0,
      grammarScore: 0,
      topicScore: 0,
      overallContent: 0,
    };

    const allWords = [];
    const recognizedWords = [];
    const currentText = [];
    const fluencyScores = [];
    const prosodyScores = [];
    const durations = [];
    let startOffset = 0;
    let recognizedText = "";
    let contentAssessmentResult = null;

    // Calculate pronunciation scores (same logic as existing function)
    function calculatePronunciationScores() {
      if (allWords.length === 0) {
        console.error("No words recognized - speech detection failed");
        return;
      }

      const resText = currentText.join(" ").toLowerCase().replace(/[^\w\s']/g, "");
      const wholelyrics = referenceText.toLowerCase().replace(/[^\w\s']/g, "");

      const wholelyricsArry = wholelyrics.split(" ").filter(Boolean);
      const resTextArray = resText.split(" ").filter(Boolean);

      const diff = new difflib.SequenceMatcher(null, wholelyricsArry, resTextArray);
      const lastWords = [];

      for (const d of diff.getOpcodes()) {
        if (d[0] === "insert" || d[0] === "replace") {
          for (let j = d[3]; j < d[4]; j++) {
            if (allWords[j]) {
              allWords[j].PronunciationAssessment.ErrorType = "Insertion";
              lastWords.push(allWords[j]);
            }
          }
        }
        if (d[0] === "delete" || d[0] === "replace") {
          for (let i = d[1]; i < d[2]; i++) {
            lastWords.push({
              Word: wholelyricsArry[i],
              PronunciationAssessment: { ErrorType: "Omission" },
            });
          }
        }
        if (d[0] === "equal") {
          for (let k = d[3]; k < d[4]; k++) {
            lastWords.push(allWords[k]);
          }
        }
      }

      // Completeness score
      const recognizedWordsRes = recognizedWords.filter(
        (w) => w.PronunciationAssessment.ErrorType === "None"
      );
      let compScore = Math.min(100, Math.round((recognizedWordsRes.length / wholelyricsArry.length) * 100));
      pronunciationScores.compScore = compScore;

      // Accuracy score
      const accuracyScores = lastWords
        .filter((w) => w.PronunciationAssessment.ErrorType !== "Insertion")
        .map((w) => Number(w?.PronunciationAssessment?.AccuracyScore ?? 0));

      pronunciationScores.accuracyScore = accuracyScores.length > 0
        ? Math.round(_.sum(accuracyScores) / accuracyScores.length)
        : 0;

      // Fluency score
      if (startOffset && durations.length > 0) {
        const weighted = fluencyScores.map((x, i) => x * durations[i]);
        pronunciationScores.fluencyScore = Math.round(_.sum(weighted) / _.sum(durations));
      }

      // Prosody score
      pronunciationScores.prosodyScore = prosodyScores.length > 0
        ? Math.round(_.sum(prosodyScores) / prosodyScores.length)
        : 0;

      // Overall pronunciation score
      pronunciationScores.pronScore = Math.round(
        pronunciationScores.accuracyScore * 0.4 +
        pronunciationScores.fluencyScore * 0.3 +
        pronunciationScores.prosodyScore * 0.3
      );

      return lastWords;
    }

    // Process Azure content assessment results
    function processContentAssessment(contentResult) {
      if (!contentResult) {
        console.warn("No content assessment result available");
        return;
      }

      contentScores.vocabularyScore = Number(contentResult.VocabularyScore.toFixed(1));
      contentScores.grammarScore = Number(contentResult.GrammarScore.toFixed(1));
      contentScores.topicScore = Number(contentResult.TopicScore.toFixed(1));

      // Calculate overall content score (weighted average)
      contentScores.overallContent = Math.round(
        (contentScores.vocabularyScore * 0.4) +
        (contentScores.grammarScore * 0.3) +
        (contentScores.topicScore * 0.3)
      );

      return {
        vocabularyScore: contentScores.vocabularyScore,
        grammarScore: contentScores.grammarScore,
        topicScore: contentScores.topicScore,
        overallContent: contentScores.overallContent
      };
    }

    // Event handlers
    reco.recognized = (s, e) => {
      if (!e.result || !e.result.text || e.result.text === "." || e.result.reason === sdk.ResultReason.NoMatch) {
        return;
      }

      recognizedText = e.result.text;
      const jo = JSON.parse(e.result.properties.getProperty(sdk.PropertyId.SpeechServiceResponse_JsonResult));

      if (!jo.NBest || jo.NBest.length === 0) {
        return;
      }

      const nb = jo["NBest"][0];

      // Capture content assessment results if available
      if (nb.ContentAssessment) {
        contentAssessmentResult = nb.ContentAssessment;
      }

      if (!nb.Words || nb.Words.length === 0) {
        return;
      }

      // Filter out words with Omission error
      const spokenWords = nb.Words.filter(w => w.PronunciationAssessment.ErrorType !== "Omission");

      if (spokenWords.length === 0) {
        return;
      }

      startOffset = spokenWords[0].Offset;
      const localtext = _.map(spokenWords, (item) => item.Word.toLowerCase());
      currentText.push(...localtext);

      fluencyScores.push(nb.PronunciationAssessment.FluencyScore);
      prosodyScores.push(nb.PronunciationAssessment.ProsodyScore);

      const durationList = [];
      _.forEach(spokenWords, (word) => {
        recognizedWords.push(word);
        durationList.push(word.Duration);
      });
      durations.push(_.sum(durationList));

      allWords.push(...spokenWords);
    };

    reco.canceled = (s, e) => {
      if (e.reason === sdk.CancellationReason.Error) {
        console.error("Azure Speech SDK Error:", e.errorDetails);
      }
      reco.close();
    };

    // Start recognition
    return new Promise((resolve, reject) => {
      reco.recognizeOnceAsync(
        (result) => {
          setTimeout(() => {
            const wordDetails = calculatePronunciationScores();
            const contentDetails = processContentAssessment(contentAssessmentResult);

            // Calculate combined MTI Index
            const MTI_Index = 100 - (
              (pronunciationScores.accuracyScore * 0.4) +
              (pronunciationScores.fluencyScore * 0.3) +
              (pronunciationScores.prosodyScore * 0.3)
            );

            // Combined overall score (50% pronunciation + 50% content)
            const combinedScore = Math.round(
              pronunciationScores.pronScore * 0.5 +
              contentScores.overallContent * 0.5
            );

            const results = {
              pronunciation: {
                scores: {
                  accuracy: pronunciationScores.accuracyScore,
                  fluency: pronunciationScores.fluencyScore,
                  completeness: pronunciationScores.compScore,
                  prosody: pronunciationScores.prosodyScore,
                  overall: pronunciationScores.pronScore,
                },
                mtiIndex: _.round(MTI_Index, 1),
                wordDetails: _.map(wordDetails, (w, i) => ({
                  position: i + 1,
                  word: w.Word,
                  accuracy: w.PronunciationAssessment.AccuracyScore ?? "NA",
                  error: w.PronunciationAssessment.ErrorType,
                })),
                summary: {
                  totalWords: wordDetails.length,
                  correctWords: _.filter(wordDetails, w => w.PronunciationAssessment.ErrorType === "None").length,
                  omissions: _.filter(wordDetails, w => w.PronunciationAssessment.ErrorType === "Omission").length,
                  insertions: _.filter(wordDetails, w => w.PronunciationAssessment.ErrorType === "Insertion").length,
                }
              },
              content: {
                scores: contentDetails || {
                  vocabularyScore: 0,
                  grammarScore: 0,
                  topicScore: 0,
                  overallContent: 0
                },
                recognizedText: recognizedText,
                topic: topic,
                summary: {
                  vocabulary: `${contentScores.vocabularyScore}/100 vocabulary score`,
                  grammar: `${contentScores.grammarScore}/100 grammar score`,
                  topic: `${contentScores.topicScore}/100 topic relevance`,
                  overall: `${contentScores.overallContent}/100 overall content score`
                }
              },
              combined: {
                overallScore: combinedScore,
                pronunciationWeight: 50,
                contentWeight: 50,
                recommendation: combinedScore >= 80 ? "Excellent" :
                  combinedScore >= 60 ? "Good" :
                    combinedScore >= 40 ? "Fair" : "Needs Improvement"
              }
            };

            console.log("\n" + "=".repeat(60));
            console.log("COMPREHENSIVE SPEECH ASSESSMENT RESULTS");
            console.log("=".repeat(60));

            console.log("\n📢 PRONUNCIATION ASSESSMENT:");
            console.log("-".repeat(30));
            _.forEach(results.pronunciation.scores, (value, key) => {
              console.log(`  ${_.capitalize(key)}: ${value}`);
            });
            console.log(`\n  Mother Tongue Influence Index: ${results.pronunciation.mtiIndex} (Lower = Better)`);

            console.log("\n📝 CONTENT ASSESSMENT:");
            console.log("-".repeat(30));
            console.log(`  Topic: ${topic}`);
            if (results.content.scores) {
              _.forEach(results.content.scores, (value, key) => {
                console.log(`  ${_.startCase(key)}: ${value}${key === 'overallContent' ? '%' : ''}`);
              });
            } else {
              console.log("  No content assessment available");
            }

            console.log("\n🎯 COMBINED RESULTS:");
            console.log("-".repeat(30));
            console.log(`  Overall Score: ${results.combined.overallScore}/100`);
            console.log(`  Recommendation: ${results.combined.recommendation}`);
            console.log(`  Pronunciation Weight: ${results.combined.pronunciationWeight}%`);
            console.log(`  Content Weight: ${results.combined.contentWeight}%`);

            console.log("\n📊 DETAILED BREAKDOWN:");
            console.log("-".repeat(30));
            console.log("Pronunciation Summary:");
            _.forEach(results.pronunciation.summary, (value, key) => {
              console.log(`  ${_.startCase(key)}: ${value}`);
            });
            console.log("\nContent Summary:");
            _.forEach(results.content.summary, (value, key) => {
              console.log(`  ${_.startCase(key)}: ${value}`);
            });

            console.log("\n📋 WORD DETAILS:");
            console.log("-".repeat(30));
            _.forEach(results.pronunciation.wordDetails, w => {
              console.log(`  ${w.position}. ${w.word} | Accuracy: ${w.accuracy} | Error: ${w.error}`);
            });

            console.log("=".repeat(60) + "\n");

            reco.close();
            resolve(results);
          }, 100);
        },
        (err) => {
          console.error("Recognition error:", err);
          reco.close();
          reject(err);
        }
      );
    });

  } finally {
    // Clean up temp files
    if (tempInputFile && fs.existsSync(tempInputFile)) {
      try {
        fs.unlinkSync(tempInputFile);
      } catch (e) {
        // Silent cleanup
      }
    }
    if (tempWavFile && fs.existsSync(tempWavFile)) {
      try {
        fs.unlinkSync(tempWavFile);
      } catch (e) {
        // Silent cleanup
      }
    }
  }
};

// contentAndPronunciationAssessmentWithSignedUrl("https://pehchaan-audio-answer-upload-dev.s3.ap-south-1.amazonaws.com/user_9194_attempt_36058_interview_question_767.wav?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Credential=AKIAT7V3L5T3FQOQE3VF%2F20251021%2Fap-south-1%2Fs3%2Faws4_request&X-Amz-Date=20251021T063635Z&X-Amz-Expires=3600&X-Amz-Signature=880bf9d598b5f1f91ea8f2e4a967ebbce7338fa28794255928691e6d9470604e&X-Amz-SignedHeaders=host&x-id=GetObject", "");