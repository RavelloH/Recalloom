CREATE TABLE search_settings (
  id INTEGER PRIMARY KEY CHECK(id=1),
  default_result_limit INTEGER NOT NULL CHECK(typeof(default_result_limit)='integer' AND default_result_limit BETWEEN 5 AND 30),
  max_result_limit INTEGER NOT NULL CHECK(typeof(max_result_limit)='integer' AND max_result_limit BETWEEN default_result_limit AND 30)
);

INSERT INTO search_settings(id,default_result_limit,max_result_limit) VALUES(1,10,10);
