-- Local face embeddings for guest “find my photos” (own server, no paid API).
ALTER TABLE tblPhotoFace
    ADD COLUMN embedding JSON NULL AFTER confidence;
